import {attachFinalityGuard,closeFinalityGuard} from "./finality-guard.ts";
import {PublicSendEvidence} from "./public-send-evidence.ts";
import { PublicReservations } from "./public-reservations.ts";
import { planFromSource } from "./public-coin-plan.ts";
import { publicContext, resendPublic, retainPublic, submitPublic, type PublicWalletState } from "./wallet-public.ts";
import { WalletAddresses } from "./wallet-addresses.ts";
import { type AddressProofDocument, type AddressProofRequest, burnAddress } from "../address.ts";
import { formatTrai } from "../amount.ts";
import type { TenraiClient } from "../client.ts";
import { TenraiWalletError } from "../errors.ts";
import type { TransactionLifecycle } from "../types/transaction.ts";
import type { Network } from "../types/common.ts";
import type { StakePositionView } from "../types/staking.ts";
import * as compounding from "./compounding.ts";
import { type Context, type Desk, NETWORKS, type StakeOperation } from "./context.ts";
import * as funds from "./funds.ts";
import { DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX, KeyChain, type WalletRoot } from "./keychain.ts";
import { Messenger } from "./messenger.ts";
import type { MultisigSession } from "./multisig.ts";
import type { NativeLockSession, NativeLockSpendReview, SignedNativeLockSpend } from "./native-locks.ts";
import {
  type Coin,
  type OperationSigners,
  type Owner,
  type Plan,
  plan,
  sign,
} from "./plan.ts";
import { openSavedSends } from "./private-send-records.ts";
import { conversionHeldKeys, readConversions } from "./private-conversions.ts";
import { statementScan, validateStatementSend } from "./private-send-evidence.ts";
import { PrivateStoreSession } from "./private-store-session.ts";
import { PublicTransferJournal, validatePublicTransfer } from "./public-transfer-journal.ts";
import { PrivateNotes, type PrivateNotesOptions } from "./private-notes.ts";
import { toHex } from "./protocol.ts";
import { transferPayloadHex } from "./recipients.ts";
import { type Bindings, protocolBindings } from "./runtime.ts";
import * as staking from "./staking.ts";
import type {
  ActivityOptions,
  Branch,
  BondRequest,
  BurnRequest,
  CompoundOptions,
  ExitValidatorRequest,
  FeeOptions,
  MergeOptions,
  Payment,
  PositionRequest,
  PreparedTransfer,
  RegisterValidatorRequest,
  RotateValidatorRequest,
  ScheduleValidatorCommissionRequest,
  SendRequest,
  SentTransfer,
  SetStakeRewardAddressRequest,
  SignedTransfer,
  SweepRequest,
  UpdateValidatorEndpointRequest,
  ValidatorHeartbeatRequest,
  WalletActivity,
  WalletBalance,
  WalletOptions,
  WalletOutput,
} from "./types.ts";


interface Built {
  prepared: PreparedTransfer & { wireHex: string };
  spent: Coin[];
  manifest: string;
}

/** Retained signed transaction. An HTLC claim may include its preimage. */
export interface OpenTransfer {
  transactionId: string;
  wireHex: string;
  /** Manifest used for the original signature. */
  manifest?: string;
  validUntil: bigint;
  sentAt: number;
  /** Keep unresolved submissions until verified reconciliation. */
  needsReview?: boolean;
  /** Pause retries after a reported expiry, settlement or spent input. */
  resendPaused?: boolean;
  /** Exported transactions become eligible for resends after `submit`. */
  exported?: boolean;
  /** Outpoints reserved by the original transaction. */
  spends: { key: string; address: string }[];
}

/** HD wallet backed by the protocol WASM. */
export class Wallet {
  readonly network: Network;
  readonly account: number;
  readonly #wasm: Bindings;
  readonly #keys: KeyChain;
  /** Outpoint reservations for public transfers. */
  readonly #reservations = new PublicReservations((key) => this.#privatelyHeld(key));
  readonly #pending = this.#reservations.deadlines;
  readonly #desk: Desk = {
    address: (index, branch) => this.address(index, branch),
    context: (client, fee) => this.#context(client, fee),
    base: (context) => this.#base(context),
    changeAddress: (context) => this.#changeAddress(context),
    steps: (client, context, plans) => this.#steps(client, context, plans),
    owner: (context, value) => this.#operationOwner(context, value),
    validatorSigner: (index, purpose) => this.#keys.validatorSigner(index, purpose),
    operate: (client, context, request) => this.#operate(client, context, request),
  };
  #privateNotes: PrivateNotes | undefined;
  readonly #privateHolds = new Map<string, readonly string[]>();
  #privateRestoreFailed = false;
  #privateStore: PrivateNotesOptions | undefined;
  #restoringPrivate: Promise<void> | undefined;
  #privateJournal: PrivateStoreSession | undefined;
  #publicJournal: PublicTransferJournal | undefined;
  #openingPrivate: Promise<PrivateNotes> | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
  /** Prepared reviews that this wallet can submit. */
  readonly #prepared = new WeakMap<PreparedTransfer, Built>();
  readonly #open = new Map<string, OpenTransfer>();
  readonly #addresses: WalletAddresses;
  readonly #publicState: PublicWalletState;
  readonly #recentPublicCoins: boolean;
  readonly #publicEvidence:PublicSendEvidence;

  private constructor(wasm: Bindings, root: WalletRoot, options: WalletOptions) {
    this.#wasm = wasm;
    this.#recentPublicCoins = options.recentPublicCoins === true;
    attachFinalityGuard(root,options.finalityStore);
    this.network = options.network;
    this.account = options.account ?? 0;
    this.#keys = new KeyChain(wasm, root, this.network, this.account);
    this.#addresses = new WalletAddresses(this.#keys, this.network, this.account, (coin) => this.#held(coin),options,wasm,()=>this.#privateStore?.genesisManifest??options.genesisManifest,()=>this.#heldKeys());
    this.#publicState = { wasm, network: this.network, keys: this.#keys, open: this.#open, pending: this.#pending,
      assertOpen: () => this.#requirePrivateRestored(), session: () => this.#privateJournal, journal: () => this.#publicJournal,
      save: () => this.#savePublic(),beforeSubmit:until=>this.#publicEvidence.ready(until), scan: (client) => this.#addresses.scan(client), openCoins:(client,found)=>this.#addresses.openCoins(client,found), resend: (client) => this.resend(client),
      paymentCoins: (client, anchor) => this.#addresses.paymentCoins(client, anchor),
      coinHeight: () => this.#addresses.coinHeight,
      closed: () => this.#closed, failRestore: () => { this.#privateRestoreFailed = true; },
      claimOwned: (id, keys, until) => this.#reservations.claimOwned(id, keys, until),
      releaseOwned: (id, keys) => this.#reservations.releaseOwned(id, keys) };
    this.#publicEvidence=new PublicSendEvidence(this.#publicState,{wasm,network:this.network,account:this.account,root:()=>this.#keys.root(),genesis:()=>this.#privateStore?.genesisManifest??options.genesisManifest});
  }

  static async fromMnemonic(mnemonic: string, options: WalletOptions): Promise<Wallet> {
    if (!NETWORKS.includes(options.network)) {
      throw new TypeError("network must be mainnet, testnet, testnet100 or development");
    }
    const wasm = await protocolBindings();
    const words = typeof mnemonic === "string" ? mnemonic.trim().toLowerCase().split(/[\s,]+/) : [];
    if (words.length !== 24) {
      throw new TenraiWalletError("the recovery phrase must have 24 words", "invalid");
    }
    let entropy: Uint8Array;
    try {
      entropy = wasm.mnemonicEntropy(words.join(" "));
    } catch {
      throw new TenraiWalletError("the recovery phrase is not a valid 24-word phrase", "invalid");
    }
    try {
      const wallet = new Wallet(wasm, new wasm.WalletRoot(entropy, options.passphrase ?? ""), options);
      try {
        if (options.privateStore) await wallet.restorePrivatePending(await options.privateStore({ network: wallet.network, account: wallet.account, address: wallet.address(), fingerprint: wallet.fingerprint }));
        return wallet;
      } catch (error) {
        await wallet.close();
        throw error;
      }
    } finally {
      entropy.fill(0);
    }
  }

  /** Generate a wallet and its recovery phrase. Back up the phrase and passphrase. */
  static async generate(options: WalletOptions): Promise<{ wallet: Wallet; mnemonic: string }> {
    const wasm = await protocolBindings();
    const entropy = crypto.getRandomValues(new Uint8Array(32));
    try {
      const mnemonic = wasm.mnemonicFromEntropy(entropy);
      return { wallet: await Wallet.fromMnemonic(mnemonic, options), mnemonic };
    } finally {
      entropy.fill(0);
    }
  }

  get fingerprint(): string { return this.#addresses.fingerprint; }
  /** Highest used receive and change indices after a scan. */
  get usedAddresses(): Readonly<Record<Branch, number>> | undefined { return this.#addresses.usedAddresses; }
  /** Restore scan boundaries without lowering them. */
  rememberUsed(used: Record<Branch, number>): void { this.#addresses.rememberUsed(used); }
  /** Issue the next receiving address after scanning or restoring used indices. */
  newAddress(): { index: number; address: string } { return this.#addresses.newAddress(); }
  get lastIssued(): number { return this.#addresses.lastIssued; }
  rememberIssued(index: number): void { this.#addresses.rememberIssued(index); }
  /** Scan owned addresses. An explicit rebuild replaces the advisory coin cache. */
  rescan(client: TenraiClient, options: { depth?: number;rebuildCoinCache?:boolean } = {}): Promise<Readonly<Record<Branch, number>>> { return this.#addresses.rescan(client, options); }
  address(index = 0, branch: Branch = "receive"): string { return this.#addresses.address(index, branch); }
  multisigMemberPublicKey(index = 0, branch: Branch = "receive"): Uint8Array { return this.#addresses.multisigMemberPublicKey(index, branch); }
  /** Derive a validator key from the reserved change-index range. */
  validatorConsensusPublicKey(index = DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX): Uint8Array { return this.#addresses.validatorConsensusPublicKey(index); }
  /** Sign the exact reviewed multisig template with this member key. */
  signMultisigPackage(session: MultisigSession, bytes: Uint8Array, reviewed: string, index = 0, branch: Branch = "receive"): Uint8Array {
    return this.#addresses.signMultisigPackage(session, bytes, reviewed, index, branch);
  }
  /** Verify a conditional input using the local trust root and finality guard. */
  reviewNativeLockSpend(session:NativeLockSession,client:TenraiClient,request:Parameters<NativeLockSession["prepareSpend"]>[1]){
    this.#requirePrivateRestored();return session.prepareSpend(client,request,this.#publicEvidence);
  }
  /** Sign a reviewed native spend and durably reserve its input before export. */
  async signNativeLockSpend(session: NativeLockSession, review: NativeLockSpendReview, index = 0, branch: Branch = "receive"): Promise<SignedNativeLockSpend> {
    const { transactionId, wireHex, amount, fee, validUntil } = await this.exportSigned(await this.prepareNativeLockSpend(session, review, index, branch));
    return Object.freeze({ transactionId, wireHex, amount, fee, validUntil });
  }
  /** Prepare a reviewed native spend for managed submission. */
  async prepareNativeLockSpend(session: NativeLockSession, review: NativeLockSpendReview, index = 0, branch: Branch = "receive"): Promise<PreparedTransfer> {
    session.assertOwner(review,this.#publicEvidence);
    const signed = await this.#addresses.signNativeLockSpend(session, review, index, branch);
    return this.#review({
      prepared: { ...signed, change: 0n, inputs: 1 },
      spent: [{ address: review.descriptor.address, transactionId: review.outpoint.transaction_id, outputIndex: review.outpoint.output_index, amount: review.inputAmount }],
      manifest: session.transactionManifest(review),
    });
  }

  owns(address: string): boolean { return this.#addresses.owns(address); }
  /** Return the derivation path for an address already known to the wallet. */
  pathOf(address: string): Readonly<{ branch: Branch; index: number }> | undefined { return this.#addresses.pathOf(address); }
  balance(client: TenraiClient): Promise<WalletBalance> { return this.#addresses.balance(client); }
  /** Return up to the 256 largest outputs. Use `outputPage` for a canonical page. */
  outputs(client: TenraiClient,options:{limit?:number;address?:string}={}): Promise<WalletOutput[]> { return this.#addresses.outputs(client,options); }
  outputPage(client:TenraiClient,query:import("./public-coin-store.ts").PublicCoinQuery={}){return this.#addresses.outputPage(client,query);}
  /** Finalized activity, newest first. */
  activity(client: TenraiClient, options: ActivityOptions = {}): Promise<WalletActivity[]> { return this.#addresses.activity(client, options); }
  positions(client: TenraiClient): Promise<StakePositionView[]> { return this.#addresses.positions(client); }
  proveAddress(request: AddressProofRequest | string, options: { now?: number } = {}): Promise<AddressProofDocument> { return this.#addresses.proveAddress(request, options); }
  /** Build a transfer review and retain its original signed bytes for `submit` or `exportSigned`. */
  async prepare(client: TenraiClient, request: SendRequest): Promise<PreparedTransfer> {
    return this.#review(await this.#payment(client, request, false));
  }

  /**
   * A payment of exactly `amount` to this wallet, prepared and not sent: its output is the coin an exact ENTER
   * spends, and the change stays public. Send `prepared` with `submit`; see `PrivateNotes.beginConversion`.
   */
  async prepareSplit(client: TenraiClient, amount: bigint): Promise<{ prepared: PreparedTransfer; transactionId: string; outputIndex: number; address: string; feeAtoms: bigint; validUntil: number }> {
    if (typeof amount !== "bigint" || amount <= 0n) throw new TenraiWalletError("a split needs an amount above zero", "invalid");
    const address = this.address();
    const prepared = await this.prepare(client, { to: address, amount });
    const built = this.#prepared.get(prepared) as Built;
    const wire = Uint8Array.from((built.prepared.wireHex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));
    const inspected = JSON.parse(this.#wasm.inspectTransaction(wire, built.manifest)) as { body: { outputs: { address: string; amount: string | number }[] } };
    const outputIndex = inspected.body.outputs.findIndex((output) => output.address === address && BigInt(output.amount) === amount);
    if (outputIndex < 0) throw new TenraiWalletError("the prepared split does not pay the exact amount to this wallet", "invalid");
    return { prepared, transactionId: prepared.transactionId, outputIndex, address, feeAtoms: prepared.fee, validUntil: Number(prepared.validUntil) };
  }

  /** Whether this wallet keeps `transactionId` as sent and not yet settled; a conversion's split waits for it. */
  transferOpen(transactionId: string): boolean {
    return this.#open.has(transactionId);
  }

  /** Reserve and send the exact transfer prepared by this wallet. */
  async submit(client: TenraiClient, prepared: PreparedTransfer): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    this.#requirePrivateRestored();
    const built = this.#prepared.get(prepared);
    if (!built) {
      throw new TenraiWalletError("only a transfer this wallet prepared can be submitted", "invalid");
    }
    // An exported transfer already owns its reservations.
    if (this.#open.get(built.prepared.transactionId)?.exported !== true) {
      if (built.spent.some((coin) => this.#held(coin))) {
        throw new TenraiWalletError("a transfer sent since then holds these outputs; prepare it again", "rejected");
      }
      this.#reservations.claimOwned(built.prepared.transactionId, built.spent.map(funds.outpoint), built.prepared.validUntil);
    }
    const sent = await this.#submitBuilt(client, built);
    this.#prepared.delete(prepared);
    return sent;
  }

  /** Export signed bytes after the input reservations commit durably. */
  async exportSigned(prepared: PreparedTransfer): Promise<SignedTransfer> {
    this.#requirePublicSubmission();
    const built = this.#prepared.get(prepared);
    if (!built) {
      throw new TenraiWalletError("only a transfer this wallet prepared can be exported", "invalid");
    }
    if (!this.#open.has(built.prepared.transactionId) && built.spent.some((coin) => this.#held(coin))) {
      throw new TenraiWalletError("a transfer sent since then holds these outputs; prepare it again", "rejected");
    }
    await retainPublic(this.#publicState, this.#entry(built));
    return Object.freeze({ ...built.prepared, manifest: built.manifest });
  }

  #review(built: Built): PreparedTransfer {
    const { transactionId, amount, fee, change, inputs, validUntil } = built.prepared;
    const review: PreparedTransfer = Object.freeze({ transactionId, amount, fee, change, inputs, validUntil });
    this.#prepared.set(review, built);
    return review;
  }

  #entry(built: Built): OpenTransfer {
    return { transactionId: built.prepared.transactionId, wireHex: built.prepared.wireHex, manifest: built.manifest,
      validUntil: built.prepared.validUntil, sentAt: Date.now(), spends: built.spent.map((coin) => ({ key: funds.outpoint(coin), address: coin.address })) };
  }

  /** Submit a transfer. An ambiguous response raises `unconfirmed`. */
  async send(client: TenraiClient, request: SendRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return this.#submitBuilt(client, await this.#payment(client, request, true));
  }

  /** Send to the network's unspendable burn address. */
  async burn(client: TenraiClient, request: BurnRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return this.send(client, { ...request, to: burnAddress(this.network) });
  }

  /**
   * Retry unknown, executable transfers using their original bytes, at most every 30 seconds.
   * Returns the IDs accepted by the node.
   */
  async resend(client: TenraiClient): Promise<string[]> {
    this.#requirePrivateRestored();
    return this.#privateJournal ? this.#privateJournal.run(() => this.#resendOwned(client)) : this.#resendOwned(client);
  }

  async #savePublic(): Promise<void> {
    await this.#publicJournal?.save(this.openTransfers());
  }

  async #resendOwned(client: TenraiClient): Promise<string[]> {
    await this.#publicEvidence.reconcile(client).catch(()=>[]);
    this.#requirePrivateRestored();
    return resendPublic(this.#publicState, client);
  }
  reconcilePublic(client:TenraiClient):Promise<string[]>{this.#requirePrivateRestored();return this.#publicEvidence.reconcile(client);}
  unknownPublicOutcome(transactionId:string){this.#requirePrivateRestored();if(!this.#publicJournal)throw new TenraiWalletError("configure a durable public journal first","rejected");return this.#publicJournal.unknown(transactionId);}
  unknownPublicOutcomes(options:{after?:string;limit?:number}={}){this.#requirePrivateRestored();if(!this.#publicJournal)throw new TenraiWalletError("configure a durable public journal first","rejected");return this.#publicJournal.unknownPage(options.after,options.limit);}

  /** Return copies of the retained public transfers. */
  openTransfers(): OpenTransfer[] {
    return [...this.#open.values()].map((entry) => ({ ...entry, spends: entry.spends.map((spend) => ({ ...spend })) }));
  }

  /** Import retained transfers when the wallet has no managed public journal. */
  keepOpen(transfers: readonly OpenTransfer[]): void {
    if (this.#publicJournal) throw new TenraiWalletError("the durable public journal restores this wallet; close it before explicit recovery import", "rejected");
    this.#installOpen(transfers);
  }

  #installOpen(transfers: readonly OpenTransfer[], authenticatedJournal = false): void {
    if (transfers.length > 1024) throw new TenraiWalletError("Too many retained public transfers.", "rejected");
    const checked = transfers.map(entry => validatePublicTransfer(this.#wasm, this.network,
      { ...entry, validUntil: entry.validUntil.toString() }, this.#publicJournal?.chainId));
    if (new Set(checked.map(entry => entry.transactionId)).size !== checked.length) throw new TenraiWalletError("A retained public transfer is repeated.", "rejected");
    this.#reservations.retainMany(checked.map(entry => ({ owner: entry.transactionId,
      keys: entry.spends.map(spend => spend.key), validUntil: entry.validUntil })));
    for (const entry of checked) this.#open.set(entry.transactionId, { ...entry,
      needsReview: authenticatedJournal && entry.needsReview === false ? false : true });
  }

  /**
   * Return the most a single transfer can send after fees, within the input limit.
   * Defaults to the first receiving address and returns zero if the fee cannot be covered.
   */
  async maxSendable(client: TenraiClient, request: FeeOptions & { to?: string; payload?: string | Uint8Array } = {}): Promise<bigint> {
    return compounding.maxSendable(this.#desk, client, request);
  }

  /**
   * Confirm and finalize each needed compounding round before preparing the payment.
   * Up to 64 compounds per call. Throws `insufficient` when compounding cannot make it fit.
   */
  async mergeFor(client: TenraiClient, request: SendRequest, options: MergeOptions = {}): Promise<SentTransfer[]> {
    this.#requirePublicSubmission();
    return compounding.mergeFor(this.#desk, client, request, options);
  }

  /** Sweep spendable outputs to one address, up to 64 transfers per call. */
  async sweep(client: TenraiClient, request: SweepRequest): Promise<SentTransfer[]> {
    this.#requirePublicSubmission();
    return compounding.sweep(this.#desk, client, request);
  }

  /**
   * Merge outputs per address above the configured threshold, up to 64 transfers per call.
   */
  async compound(client: TenraiClient, options: CompoundOptions = {}): Promise<SentTransfer[]> {
    this.#requirePublicSubmission();
    return compounding.compound(this.#desk, client, options);
  }

  /** Bond to a validator after checking finalized delegation state. */
  async bond(client: TenraiClient, request: BondRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.bond(this.#desk, client, request);
  }

  async unbond(client: TenraiClient, request: PositionRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.position(this.#desk, client, request, "unbond");
  }

  /** Withdraw a position once it is `withdrawable`. */
  async withdraw(client: TenraiClient, request: PositionRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.position(this.#desk, client, request, "withdraw");
  }

  /** Register a self-bond and prove possession of the new consensus key. */
  async registerValidator(client: TenraiClient, request: RegisterValidatorRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.registerValidator(this.#desk, client, request);
  }

  /** Schedule exit using the finalized owner nonce. */
  async exitValidator(client: TenraiClient, request: ExitValidatorRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.exitValidator(this.#desk, client, request);
  }

  /** Rotate a validator key and endpoint using the finalized registry record. */
  async rotateValidator(client: TenraiClient, request: RotateValidatorRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.rotateValidator(this.#desk, client, request);
  }

  /** Update the endpoint using the current consensus key. */
  async updateValidatorEndpoint(client: TenraiClient, request: UpdateValidatorEndpointRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.updateValidatorEndpoint(this.#desk, client, request);
  }

  /** Schedule commission in the active rules' 10-basis-point increments. */
  async scheduleValidatorCommission(client: TenraiClient, request: ScheduleValidatorCommissionRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.scheduleValidatorCommission(this.#desk, client, request);
  }

  async setStakeRewardAddress(client: TenraiClient, request: SetStakeRewardAddressRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.setStakeRewardAddress(this.#desk, client, request);
  }

  /** Sign a heartbeat for the next finalized epoch. */
  async heartbeatValidator(client: TenraiClient, request: ValidatorHeartbeatRequest): Promise<SentTransfer> {
    this.#requirePublicSubmission();
    return staking.heartbeatValidator(this.#desk, client, request);
  }

  /** Keep one messenger session per wallet. Its key stays in WASM. */
  messenger(client: TenraiClient): Messenger {
    return new Messenger(
      {
        root: () => this.#keys.root(),
        owns: (address) => this.owns(address),
        primaryAddress: () => this.address(),
        cachedAmounts: (after) => this.#addresses.cachedAmounts(after),
        activity: (target, options) => this.activity(target, options),
        outputs: (target,options) => this.outputs(target,options),
        send: (target, request) => this.send(target, request),
      },
      client,
    );
  }

  /** Stops new spending immediately; resolves after outstanding work, key cleanup and store release. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    this.#closing = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void this.#closing.catch(() => {});
    this.#closed = true;
    const notes = this.#privateNotes?.close();
    const publicEvidence=this.#publicEvidence.close();
    this.#privateJournal?.close();
    const starting = [this.#restoringPrivate, this.#openingPrivate].map((work) => work?.then(() => {}, () => {}));
    void Promise.allSettled([notes,publicEvidence,closeFinalityGuard(this.#keys.root()), this.#addresses.close(), this.#privateJournal?.closed, ...starting]).then((settled) => {
      this.#keys.close();
      const failed = settled.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }).then(resolve, reject);
    return this.#closing;
  }

  async #payment(client: TenraiClient, request: SendRequest, reserve: boolean): Promise<Built> {
    const given = request as SendRequest & Partial<Payment> & { payments?: Payment[] };
    if (given.payments !== undefined && (given.to !== undefined || given.amount !== undefined)) {
      throw new TenraiWalletError("pass either `to` and `amount` or `payments`", "invalid");
    }
    const payments = given.payments ?? [{ to: given.to as string, amount: given.amount as bigint }];
    if (!Array.isArray(payments) || payments.length === 0) {
      throw new TenraiWalletError("name at least one recipient", "invalid");
    }
    for (const payment of payments) {
      if (typeof payment?.amount !== "bigint" || payment.amount <= 0n) {
        throw new TenraiWalletError("the amount must be a positive bigint of atoms", "invalid");
      }
    }
    const useRecent = this.#recentPublicCoins && !request.include?.length;
    let reselected = false;
    payment: for (let reuseCoins = useRecent; ; reuseCoins = false) {
      const context = await publicContext(this.#publicState, client, request, { foreground: true, reuseCoins });
      try {
        if (payments.length > context.rules.maxOutputs - 1) {
          throw new TenraiWalletError(
            `one transfer pays at most ${context.rules.maxOutputs - 1} recipients next to its change`,
            "too-many-outputs",
          );
        }
        const outputs = payments.map((payment) => ({ address: context.protocol.parseAddress(payment.to), amount: payment.amount }));
        if (new Set(outputs.map((output) => output.address)).size !== outputs.length) {
          throw new TenraiWalletError("a recipient appears twice", "invalid");
        }
        if((request.include?.length??0)>8)throw new TenraiWalletError("At most 8 required inputs are supported.","invalid");
        const include=await Promise.all((request.include??[]).map(async wanted=>{
          const coin=await context.inventory.get(wanted.transactionId+":"+wanted.outputIndex);
          if(!coin||this.#held(coin))throw new TenraiWalletError("A required input is unavailable.","invalid");
          return coin;
        }));
        const planned = await this.#plan(context, {
          ...this.#base(context),
          include,
          payments: outputs,
          changeAddress: this.#changeAddress(context),
          payloadHex: transferPayloadHex(
            request.payload,
            payments.map((payment) => payment.payload),
            context.rules.maxPayloadBytes,
          ),
        });
        const amount = outputs.reduce((sum, output) => sum + output.amount, 0n);
        const validity = { from: context.validFrom, until: context.validUntil };
        await context.close();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const certified = await this.#publicEvidence.verifyCoins(client, planned.inputs, context.rules.chainId, validity);
          const built = await this.#publicEvidence.atCertifiedHead(certified, context.validUntil, () => {
            if (!reselected && planned.inputs.some((coin) => this.#held(coin))) return "reselect" as const;
            return this.#finish(context, planned, amount, outputs.length, reserve);
          });
          if (built === "reselect") {
            reselected = true;
            continue payment;
          }
          if (built) return built;
        }
        throw new TenraiWalletError("A newer certified cut requires a fresh input proof; prepare the payment again.", "rejected");
      } catch (error) {
        if (!(context.reusedCoins && error instanceof TenraiWalletError &&
            (error.code === "insufficient" || error.code === "compound-needed"))) throw error;
      } finally {
        await context.close();
      }
    }
  }

  async #operate(client: TenraiClient, context: Context, request: StakeOperation): Promise<SentTransfer> {
    const { operation, authorities, reserved, released } = request;
    try{
    const planned = await this.#plan(context, {
      ...this.#base(context),
      payments: [],
      changeAddress: this.#changeAddress(context),
      payloadHex: "",
      operation,
      ...(reserved === undefined ? {} : { reserved }),
      ...(released === undefined ? {} : { released }),
    });
    await this.#publicEvidence.verifyCoins(client,planned.inputs,context.rules.chainId);
    const built=this.#finish(context, planned, reserved ?? released ?? 0n, 0, true, authorities);
    await context.close();
    return this.#submitBuilt(client,built);
    }finally{await context.close();}
  }

  #context(client: TenraiClient, fee: FeeOptions): Promise<Context> { return publicContext(this.#publicState, client, fee); }

  /** Plans with the coins free now; when the rest waits in an unfinished transfer of this wallet, the error says so. */
  async #plan(context: Context, request: Parameters<typeof plan>[1]): Promise<Plan> {
    try {
      return await planFromSource(context.protocol,request,context.inventory);
    } catch (error) {
      if (!(error instanceof TenraiWalletError) || error.code !== "insufficient") {
        throw error;
      }
      let waiting=0n;
      for(const key of this.#pending.keys()){const coin=await context.inventory.get(key);if(coin)waiting+=coin.amount;}
      if (waiting === 0n) {
        throw error;
      }
      throw new TenraiWalletError(
        `not enough spendable funds right now: ${formatTrai(waiting)} TRAI wait in a transfer of this wallet that is not final yet; they are free again once a cut finalizes it`,
        "insufficient",
        { ...error.details, waiting },
      );
    }
  }

  /** Plan fields every transfer shares; the coins leave out what other sends reserved while this one read the node. */
  #base(context: Context) {
    return {
      coins: context.coins.filter((coin) => !this.#held(coin)),
      feePerMass: context.feePerMass,
      validFrom: context.validFrom,
      validUntil: context.validUntil,
      referenced: context.referenced,
    };
  }

  #changeAddress(context: Context): string {
    return this.address(context.scan.used.change + 1, "change");
  }

  /** Signs the plan; with `reserve` its inputs are held back from other transfers until they settle or expire. */
  #finish(context: Context, planned: Plan, amount: bigint, paid: number, reserve: boolean, authorities: OperationSigners = {}, claim?: symbol): Built {
    const points = planned.inputs.map(funds.outpoint);
    if (claim) this.#reservations.assertOwned(claim, points);
    else this.#reservations.assertAvailable(points);
    const signed = sign(
      context.protocol,
      planned,
      (coin) => this.#keys.signer(coin.address, "spend"),
      authorities,
    );
    if (reserve) this.#reservations.claimOwned(signed.transactionId, points, context.validUntil);
    else if (claim) this.#reservations.transfer(claim, signed.transactionId, points, context.validUntil);
    return {
      prepared: {
        transactionId: signed.transactionId,
        wireHex: toHex(signed.wire),
        amount,
        fee: planned.fee,
        change: planned.outputs.slice(paid).reduce((sum, output) => sum + output.amount, 0n),
        inputs: planned.inputs.length,
        validUntil: context.validUntil,
      },
      spent: planned.inputs,
      manifest: context.protocol.transactionManifest(),
    };
  }

  /**
   * Holds every step's inputs back first, so no other transfer takes them, then signs and submits one
   * step at a time; signing them all up front would block the page for as long as that takes.
   */
  async #steps(client: TenraiClient, context: Context, plans: Plan[]): Promise<SentTransfer[]> {
    this.#requirePrivateRestored();
    const points = plans.flatMap(planned => planned.inputs.map(funds.outpoint));
    const claim = this.#reservations.temporary(points, context.validUntil);
    const sent: SentTransfer[] = [];
    try {
      for (const planned of plans) {
        await this.#publicEvidence.verifyCoins(client,planned.inputs,context.rules.chainId);
        const built = this.#finish(context, planned, planned.outputs[0]?.amount ?? 0n, 1, false, {}, claim);
        sent.push(await this.#submitBuilt(client, built));
      }
      return sent;
    } catch (error) {
      if (error instanceof TenraiWalletError) error.details["sent"] = sent;
      throw error;
    } finally {
      // Signed transactions own their reservations. Release the unused batch inputs.
      this.#reservations.releaseOwned(claim, points);
    }
  }

  async #submitBuilt(client: TenraiClient, built: Built): Promise<SentTransfer> {
    this.#requirePrivateRestored();
    const points = built.spent.map(funds.outpoint);
    try { this.#reservations.assertOwned(built.prepared.transactionId, points); }
    catch (error) { this.#reservations.releaseOwned(built.prepared.transactionId, points); throw error; }
    const entry = this.#entry(built);
    try {
      return { ...built.prepared, lifecycle: await this.#submitPublic(client, entry) };
    } catch (error) {
      if (error instanceof TenraiWalletError && error.code === "unconfirmed") error.details["transfer"] = built.prepared;
      throw error;
    }
  }

  /** Relay an already signed artifact through the wallet's durable submission path. */
  async submitSignedPublic(client: TenraiClient, artifact: { transactionId: string; wireHex: string; manifest: string; validUntil: bigint; spends: { key: string; address: string }[] }): Promise<{ transactionId: string; lifecycle: TransactionLifecycle }> {
    this.#requirePublicSubmission();
    this.#requirePrivateRestored();
    const entry = validatePublicTransfer(this.#wasm, this.network, { ...artifact, validUntil: artifact.validUntil.toString(), sentAt: Date.now() }, this.#publicJournal?.chainId);
    const prior = this.#open.get(entry.transactionId);
    if (!prior && entry.spends.some((spend) => this.#pending.has(spend.key) || this.#privatelyHeld(spend.key))) throw new TenraiWalletError("another retained transfer holds a reviewed input", "rejected");
    if (prior) {
      if (prior.wireHex !== entry.wireHex) throw new TenraiWalletError("the retained transfer has different original bytes", "rejected");
      return { transactionId: prior.transactionId, lifecycle: await this.#submitPublic(client, prior) };
    }
    return { transactionId: entry.transactionId, lifecycle: await this.#submitPublic(client, entry) };
  }

  /** Retry the retained original signed bytes. */
  async retryPublic(client: TenraiClient, transactionId: string): Promise<{ transactionId: string; lifecycle: TransactionLifecycle }> {
    this.#requirePublicSubmission();
    this.#requirePrivateRestored();
    const entry = this.#open.get(transactionId);
    if (!entry || entry.resendPaused) throw new TenraiWalletError("the original transfer is unavailable or needs verified reconciliation", "rejected");
    return { transactionId, lifecycle: await this.#submitPublic(client, entry) };
  }

  async #submitPublic(client: TenraiClient, original: OpenTransfer): Promise<TransactionLifecycle> {
    this.#requirePrivateRestored();
    const run = () => submitPublic(this.#publicState, client, original);
    return this.#privateJournal ? this.#privateJournal.run(run) : run();
  }

  #held(coin: Coin): boolean {
    const outpoint = funds.outpoint(coin);
    return this.#pending.has(outpoint) || this.#privatelyHeld(outpoint);
  }

  #heldKeys():ReadonlySet<string>{
    return new Set([...this.#pending.keys(),...[...this.#privateHolds.values()].flat(),...(this.#privateNotes?.heldCoinKeys()??[])]);
  }

  #privatelyHeld(outpoint: string): boolean {
    return [...this.#privateHolds.values()].some((inputs) => inputs.includes(outpoint)) || this.#privateNotes?.holdsCoin(outpoint) === true;
  }


  #operationOwner(context: Context, value: string): Owner {
    const address = context.protocol.parseAddress(value);
    if (!this.#keys.path(address) && !this.#addresses.search(address)) {
      throw new TenraiWalletError("this wallet does not control the operation owner", "invalid");
    }
    return { address, signer: this.#keys.signer(address, "operation") };
  }

  #requirePublicSubmission():void{
    this.#requirePrivateRestored();
    if(!this.#publicJournal)throw new TenraiWalletError("configure a durable public journal before managed submission","rejected");
    this.#publicJournal.requireOutcomeStore();
  }

  #requirePrivateRestored(): void {
    if (this.#closed || this.#privateRestoreFailed || this.#restoringPrivate) {
      throw new TenraiWalletError("the stored payment journals must be restored before spending", "rejected");
    }
  }

  /** Restore public and private submission journals locally before spending. */
  async restorePrivatePending(options: PrivateNotesOptions): Promise<void> {
    if (this.#closed) throw new TenraiWalletError("the wallet is closed", "rejected");
    if (this.#privateStore && (this.#privateStore.store !== options.store || this.#privateStore.genesisManifest !== options.genesisManifest || this.#privateStore.publicTransfers !== options.publicTransfers)) {
      throw new TenraiWalletError("close the wallet before switching its private journal", "rejected");
    }
    if (this.#restoringPrivate) return this.#restoringPrivate;
    this.#privateRestoreFailed = true;
    if (options.publicTransfers && !this.#publicJournal && this.#open.size) throw new TenraiWalletError("configure the durable public journal before submitting any transfers", "rejected");
    this.#privateStore = { ...options };
    const run = (async () => {
      if (!this.#privateJournal) {
        const owned = await PrivateStoreSession.acquire(options.store);
        if (this.#closed) { owned.close(); await owned.closed; throw new TenraiWalletError("the wallet closed while acquiring its private store", "rejected"); }
        this.#privateJournal = owned;
      }
      await this.#privateJournal.drained();
      this.#privateJournal.assertOpen();
      if (this.#closed) throw new TenraiWalletError("the wallet closed while restoring its public journal", "rejected");
      if (options.publicTransfers && !this.#publicJournal) this.#publicJournal = new PublicTransferJournal(this.#wasm, this.#keys.root(),
        { network: this.network, manifest: options.genesisManifest, account: this.account }, options.publicTransfers, this.#privateJournal);
      const publicTransfers = await this.#publicJournal?.restore();
      const saved = await this.#privateJournal.store.read("sends");
      this.#privateJournal.assertOpen();
      if (this.#closed) throw new TenraiWalletError("the wallet closed while restoring its private store", "rejected");
      if (saved !== null && saved !== undefined) {
        const scan = new this.#wasm.PrivateScan(this.#keys.root(), this.network, options.genesisManifest, this.account, undefined, undefined);
        try {
          const history = openSavedSends(saved, (bytes) => scan.openSends(bytes));
          const framed = statementScan(scan);
          for (const entry of history.entries) validateStatementSend(framed, entry);
          for (const entry of history.entries) {
            if ((entry.kind === "enter" || entry.kind === "private_register")) this.#privateHolds.set(entry.digest, [...entry.inputs]);
          }
        } finally { scan.free(); }
      }
      // A split output a conversion keeps for its ENTER stays kept from the first moment of a session.
      const conversionScan = new this.#wasm.PrivateScan(this.#keys.root(), this.network, options.genesisManifest, this.account, undefined, undefined);
      try {
        const conversions = await readConversions(this.#privateJournal.store, conversionScan);
        const held = conversionHeldKeys(conversions?.active ?? null);
        if (conversions?.active && held.length) this.#privateHolds.set(`conversion-${conversions.active.id}`, held);
      } finally { conversionScan.free(); }
      this.#privateJournal.assertOpen();
      if (publicTransfers) { this.#open.clear(); this.#installOpen(publicTransfers, true); }
      this.#privateRestoreFailed = false;
    })();
    this.#restoringPrivate = run;
    try { await run; } finally { this.#restoringPrivate = undefined; }
  }

  /**
   * This account's private notes, read from `client` and checked against the wallet's trust root, and
   * spent with proofs a prover on this device makes; see `localProver`.
   */
  privateNotes(client: TenraiClient, options: PrivateNotesOptions = this.#privateStore!): Promise<PrivateNotes> {
    if (!options) return Promise.reject(new TenraiWalletError("provide the durable private store before opening private notes", "invalid"));
    if (this.#privateStore && (this.#privateStore.store !== options.store || this.#privateStore.genesisManifest !== options.genesisManifest || this.#privateStore.publicTransfers !== options.publicTransfers)) {
      return Promise.reject(new TenraiWalletError("close the wallet before switching its private journal", "rejected"));
    }
    if (this.#privateNotes && !this.#privateNotes.isClosed) return Promise.resolve(this.#privateNotes);
    if (this.#openingPrivate) return this.#openingPrivate;
    const run = this.#openPrivate(client, options);
    this.#openingPrivate = run;
    void run.finally(() => { this.#openingPrivate = undefined; }).catch(() => {});
    return run;
  }

  async #openPrivate(client: TenraiClient, options: PrivateNotesOptions): Promise<PrivateNotes> {
    for (const entry of this.#privateNotes?.onTheWay() ?? []) {
      if ((entry.kind === "enter" || entry.kind === "private_register")) this.#privateHolds.set(entry.digest, [...entry.inputs]);
    }
    this.#privateNotes?.close();
    this.#privateRestoreFailed = true;
    await this.#privateJournal?.drained();
    await this.restorePrivatePending(options);
    this.#privateRestoreFailed = true;
    let notes: PrivateNotes;
    try {
      notes = await PrivateNotes.open(this.#wasm, this.#keys.root(), this.network, this.account, client, options, async () => {
        const found = await this.#addresses.scan(client);
        const inventory=await this.#addresses.openCoins(client,found);
        try{
        const coins=await inventory.largest(8);
        if(coins.length)await this.#publicEvidence.verifyCoins(client,coins,this.#publicJournal!.chainId);
        return coins
          .filter((coin) => !this.#held(coin))
          .flatMap(({ address, transactionId, outputIndex, amount }) => {
            const path = this.#keys.path(address);
            return path ? [{ transactionId, outputIndex, amount, branch: path.branch, index: path.index }] : [];
          });
        }finally{await inventory.close();}
      }, (digest) => this.#privateHolds.delete(digest), this.#privateJournal, async (key) => {
        // One coin by outpoint, verified like the largest ones: an exact ENTER spends exactly the output a split made.
        const found = await this.#addresses.scan(client);
        const inventory = await this.#addresses.openCoins(client, found);
        try {
          const coin = await inventory.get(key);
          if (!coin) return null;
          await this.#publicEvidence.verifyCoins(client, [coin], this.#publicJournal!.chainId);
          const path = this.#keys.path(coin.address);
          return path ? { transactionId: coin.transactionId, outputIndex: coin.outputIndex, amount: coin.amount, branch: path.branch, index: path.index } : null;
        } finally { await inventory.close(); }
      });
    } catch (error) {
      // Keep the spend fence and all restored holds when pending state cannot be opened.
      throw error;
    }
    if (this.#closed) { notes.close(); throw new TenraiWalletError("the wallet closed while opening private notes", "rejected"); }
    this.#privateNotes = notes;
    this.#privateRestoreFailed = false;
    return notes;
  }
}
