import {UnknownOutcomeError} from "./unknown-outcome.ts";
import type { PublicCoinView } from "./public-coin-source.ts";
import type { TenraiClient } from "../client.ts";
import { TenraiApiError, TenraiWalletError } from "../errors.ts";
import { isFinal } from "../sockets/status.ts";
import type { FeePriority } from "../types/chain.ts";
import type { Network } from "../types/common.ts";
import type { TransactionLifecycle } from "../types/transaction.ts";
import { RECENT_PAYMENT_CUTS, type Context } from "./context.ts";
import * as funds from "./funds.ts";
import type { KeyChain } from "./keychain.ts";
import { VALIDITY_CUTS, feeRate } from "./plan.ts";
import type { PrivateStoreSession } from "./private-store-session.ts";
import { type PublicTransferJournal, validatePublicTransfer } from "./public-transfer-journal.ts";
import { ProtocolRules } from "./protocol.ts";
import type { Bindings } from "./runtime.ts";
import type { FeeOptions } from "./types.ts";
import type { OpenTransfer } from "./wallet.ts";

const PRIORITIES: readonly FeePriority[] = ["minimum", "normal", "priority"];
const RESEND_MILLIS = 30_000;

/** Transfers this session closed because a certified proof showed them final. */
export const closedFinal = new WeakSet<OpenTransfer>();

export interface PublicWalletState {
  readonly wasm: Bindings;
  readonly network: Network;
  readonly keys: KeyChain;
  readonly open: Map<string, OpenTransfer>;
  readonly pending: ReadonlyMap<string, bigint>;
  claimOwned(transactionId:string, keys:readonly string[], validUntil:bigint):void;
  releaseOwned(transactionId:string, keys:readonly string[]):void;
  assertOpen(): void;
  session(): PrivateStoreSession | undefined;
  journal(): PublicTransferJournal | undefined;
  save(): Promise<void>;
  beforeSubmit(until:bigint):Promise<void>;
  scan(client: TenraiClient): Promise<funds.Scan>;
  openCoins(client:TenraiClient,found:funds.Scan):Promise<PublicCoinView>;
  paymentCoins(client: TenraiClient, anchor: { chain: string; height: number }): Promise<{ found: funds.Scan; view: PublicCoinView; reused: boolean }>;
  /** The cut the wallet's coins were last read to. */
  coinHeight(): number | undefined;
  resend(client: TenraiClient): Promise<string[]>;
  closed(): boolean;
  failRestore(): void;
}

export async function resendPublic(state: PublicWalletState, client: TenraiClient): Promise<string[]> {
  state.assertOpen();
  if (state.open.size === 0) {
    return [];
  }
  const journal=state.journal();
  if(!journal)throw new TenraiWalletError("configure a durable public journal before managed submission","rejected");
  const { finalized } = await client.node.info({ signal: state.session()?.signal });
  state.assertOpen();
  if (!Number.isSafeInteger(finalized.height) || finalized.height < 0) throw new TenraiWalletError("invalid reported finalized height", "invalid");
  const now = Date.now();
  const taken: string[] = [];
  for (const [transactionId, entry] of state.open) {
    const unknown=await journal.unknown(transactionId);state.assertOpen();
    if(unknown){entry.needsReview=true;entry.resendPaused=true;continue;}
    if (BigInt(finalized.height) >= entry.validUntil) {
      entry.needsReview = true;
      entry.resendPaused = true;
      continue;
    }
    if (entry.resendPaused || entry.exported) continue;
    if (now - entry.sentAt < RESEND_MILLIS) {
      continue;
    }
    entry.sentAt = now;
    const status = await client.transactions.status(transactionId, { signal: state.session()?.signal }).then(
      (known) => known,
      (error: unknown) => (error instanceof TenraiApiError && error.code === "not_found" ? null : undefined),
    );
    state.assertOpen();
    if (status && isFinal(status)) {
      entry.needsReview = true;
      entry.resendPaused = true;
    } else if (status === null) {
      const alreadyUncertain = entry.needsReview === true;
      entry.needsReview = true;
      await state.save();
      state.assertOpen();
      await state.beforeSubmit(entry.validUntil);state.assertOpen();
      const receipt = await client.transactions.submit(entry.wireHex, { signal: state.session()?.signal }).catch(() => undefined);
      state.assertOpen();
      if (receipt?.transaction_id === transactionId) {
        taken.push(transactionId);
        if (!alreadyUncertain) entry.needsReview = false;
      }
    }
  }
  await state.save();
  return taken;
}

export async function publicContext(state: PublicWalletState, client: TenraiClient, fee: FeeOptions, { foreground = false, reuseCoins = false } = {}): Promise<Context> {
  state.assertOpen();
  if (fee.feePerMass !== undefined && (typeof fee.feePerMass !== "bigint" || fee.feePerMass <= 0n)) {
    throw new TenraiWalletError("feePerMass must be a positive bigint of atoms", "invalid");
  }
  if (fee.priority !== undefined && !PRIORITIES.includes(fee.priority)) {
    throw new TenraiWalletError("priority must be minimum, normal or priority", "invalid");
  }
  if (!foreground) await state.resend(client).catch(() => []);
  const call = { priority: foreground };
  const estimateFee = fee.feePerMass === undefined && fee.priority !== "minimum";
  const [manifest, fresh] = await Promise.all([client.transactions.manifest(call), reuseCoins ? undefined : state.scan(client)]);
  let protocol = new ProtocolRules(state.wasm, manifest);
  let { rules } = protocol;
  if (rules.network !== state.network) {
    throw new TenraiWalletError(`this wallet is for ${state.network}, the node runs ${rules.network}`, "wrong-network");
  }
  const { found, view: inventory, reused } = fresh
    ? { found: fresh, view: await state.openCoins(client, fresh), reused: false }
    : await state.paymentCoins(client, { chain: manifest.chain_id, height: manifest.finalized.height });
  try {
    const [latest, estimate] = await Promise.all([client.transactions.manifest(call), estimateFee ? client.fees.estimate(call) : undefined]);
    if(latest.chain_id!==manifest.chain_id||latest.network!==manifest.network||latest.params_hash!==manifest.params_hash)throw new TenraiWalletError("The network changed during public coin recovery.","wrong-network");
    if (reused && (latest.finalized.height < inventory.finalizedHeight ||
        latest.finalized.height - inventory.finalizedHeight > RECENT_PAYMENT_CUTS)) {
      await inventory.close();
      return publicContext(state, client, fee, { foreground });
    }
    protocol = new ProtocolRules(state.wasm, latest);
    rules = protocol.rules;
    if (!reused) {
      const present=new Set<string>();
      // Check only the inputs in the retained journal.
      for(const key of new Set([...state.pending.keys(),...[...state.open.values()].flatMap(entry=>entry.spends.map(spend=>spend.key))])){
        if(await inventory.get(key))present.add(key);
      }
      // Verified reconciliation releases the original transaction's reservations.
      // A missing indexed input can pause retries. Keep the original artifact.
      let publicChanged = false;
      for (const entry of state.open.values()) {
        if (entry.spends.some((spend) => state.keys.path(spend.address) !== undefined && !present.has(spend.key))) {
          if (entry.needsReview) {
            if (!entry.resendPaused) publicChanged = true;
            entry.resendPaused = true;
          } else { entry.needsReview=true;entry.resendPaused=true;publicChanged=true; }
        }
      }
      if (publicChanged) await state.save();
    }
    state.assertOpen();
    const referenced = await funds.registered(client, found.held.map(entry=>entry.address), call);
    const floor = rules.minimumFeePerMass;
    const feePerMass =
      fee.feePerMass === undefined
        ? feeRate(fee.priority ?? "normal", estimate, rules)
        : fee.feePerMass > floor
          ? fee.feePerMass
          : floor;
    const window = VALIDITY_CUTS < rules.maxValidityCuts ? VALIDITY_CUTS : rules.maxValidityCuts;
    return {
      protocol,
      rules,
      scan: found,
      reusedCoins: reused,
      coins:await inventory.largest(512),
      inventory,
      close:()=>inventory.close(),
      referenced,
      feePerMass,
      validFrom: rules.finalizedHeight,
      validUntil: rules.finalizedHeight + window,
    };
  } catch (error) {
    await inventory.close().catch(() => {});
    throw error;
  }
}

/** Commit the input reservations before exporting the signed bytes. */
export async function retainPublic(state: PublicWalletState, original: OpenTransfer): Promise<void> {
  state.assertOpen();
  const journal = state.journal();
  if (!journal) throw new TenraiWalletError("configure a durable public journal before signed bytes leave the wallet", "rejected");
  const checked = validatePublicTransfer(state.wasm, state.network, { ...original, validUntil: original.validUntil.toString() }, journal.chainId);
  const archived = await journal.unknown(checked.transactionId);
  state.assertOpen();
  if (archived) throw new UnknownOutcomeError(checked.transactionId, archived.closedAt.height);
  const prior = state.open.get(checked.transactionId);
  if (prior) {
    if (prior.wireHex !== checked.wireHex || prior.manifest !== checked.manifest || prior.validUntil !== checked.validUntil
        || JSON.stringify(prior.spends) !== JSON.stringify(checked.spends)) throw new TenraiWalletError("the retained transfer has different immutable bytes", "rejected");
    return;
  }
  const entry: OpenTransfer = { ...checked, needsReview: true, exported: true };
  state.claimOwned(entry.transactionId, entry.spends.map(spend => spend.key), entry.validUntil);
  state.open.set(entry.transactionId, entry);
  try {
    await state.save();
  } catch (cause) {
    // Preserve the hold until the journal is reopened.
    state.failRestore();
    throw new TenraiWalletError("the signed transfer could not be held durably; its bytes stay in the wallet", "unconfirmed",
      { transactionId: entry.transactionId }, { cause });
  }
  state.assertOpen();
}

export async function submitPublic(state: PublicWalletState, client: TenraiClient, original: OpenTransfer): Promise<TransactionLifecycle> {
  state.assertOpen();
  const journal=state.journal();
  if(!journal)throw new TenraiWalletError("configure a durable public journal before managed submission","rejected");
  const checked = validatePublicTransfer(state.wasm, state.network, { ...original, validUntil: original.validUntil.toString() }, journal.chainId);
  const archived=await journal.unknown(checked.transactionId);
  state.assertOpen();
  if(archived)throw new UnknownOutcomeError(checked.transactionId,archived.closedAt.height);
  const prior = state.open.get(checked.transactionId);
  if (prior && (prior.wireHex !== checked.wireHex || prior.manifest !== checked.manifest || prior.validUntil !== checked.validUntil
      || JSON.stringify(prior.spends) !== JSON.stringify(checked.spends))) throw new TenraiWalletError("the retained transfer has different immutable bytes", "rejected");
  const alreadyUncertain = prior?.needsReview === true || checked.needsReview === true;
  const entry = prior ?? checked;
  entry.needsReview = true;
  delete entry.exported;
  state.claimOwned(entry.transactionId, entry.spends.map(spend => spend.key), entry.validUntil);
  state.open.set(entry.transactionId, entry);
  let uncertain = false;
  try {
    await state.save();
    state.assertOpen();
    const current = state.journal() ? await client.node.info({ signal: state.session()?.signal }) : undefined;
    state.assertOpen();
    if (current && (!Number.isSafeInteger(current.finalized.height) || current.finalized.height < 0)) throw new Error("Invalid reported finalized height.");
    if (entry.resendPaused || current && BigInt(current.finalized.height) >= entry.validUntil) {
      entry.resendPaused = true; await state.save();
      throw new TenraiWalletError("the retained transfer needs verified reconciliation before submission", "unconfirmed", { transactionId: entry.transactionId, wireHex: entry.wireHex });
    }
    await state.beforeSubmit(entry.validUntil);state.assertOpen();
    const lifecycle = await funds.submit(client, entry, { signal: state.session()?.signal,
      uncertain: async () => { uncertain = true; entry.needsReview = true; await state.save(); } });
    state.assertOpen();
    if (!uncertain && !alreadyUncertain) entry.needsReview = false;
    await state.save();
    return lifecycle;
  } catch (cause) {
    // It can be final and closed before a lost answer times out.
    if (closedFinal.has(entry)) return "finalized";
    entry.needsReview = true;
    if (!state.closed()) {
      try { await state.save(); }
      catch { state.failRestore(); }
    }
    if (cause instanceof TenraiWalletError && cause.code === "unconfirmed") throw cause;
    throw new TenraiWalletError("the original public transfer was retained; resolve its storage or execution status before creating another payment", "unconfirmed",
      { transactionId: entry.transactionId, wireHex: entry.wireHex }, { cause });
  }
}
