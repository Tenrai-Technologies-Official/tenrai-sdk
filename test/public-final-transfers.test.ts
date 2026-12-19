import assert from "node:assert/strict";
import { test } from "node:test";
import type { TenraiClient } from "../src/client.ts";
import { PublicSendEvidence } from "../src/wallet/public-send-evidence.ts";
import type { Bindings } from "../src/wallet/runtime.ts";
import { type PublicWalletState, submitPublic } from "../src/wallet/wallet-public.ts";
import type { OpenTransfer } from "../src/wallet/wallet.ts";
import { testFinality } from "./support/finality.ts";

const id = (byte: number) => byte.toString(16).padStart(96, "0");
const chain = id(7);
const sendId = (index: number) => id(0x1000 + index);
const HEAD = 60;

interface Certified { amount?: string; created?: number; source?: string }
interface Send {
  inputs?: string[];
  outputs?: (Certified | null)[];
  status?: { lifecycle: string; height: number | null };
  until?: bigint;
}

/** These doubles isolate the closing rules; certificates and Patricia proofs are verified in Rust and WASM. */
function fixture(sends: Send[], coins: number | null = HEAD) {
  const manifest = JSON.stringify({ network: "development", chain_id: chain, transaction_limits: { max_wire_bytes: 47104 } });
  const rows = sends.map(({ inputs = undefined, outputs = [{}], status = { lifecycle: "finalized", height: 50 }, until = 100n }, index) =>
    ({ inputs: inputs ?? [`${id(0x2000 + index)}:0`], outputs, status, until }));
  const open = new Map(rows.map(({ inputs, until }, index): [string, OpenTransfer] => [sendId(index), {
    transactionId: sendId(index), wireHex: `f0${index.toString(16).padStart(4, "0")}`, manifest, validUntil: until, sentAt: 0,
    spends: inputs.map((key) => ({ key, address: "dtrai1own" })) }]));
  const claims = new Map([...open.values()].flatMap((entry) => entry.spends.map(({ key }): [string, string] => [key, entry.transactionId])));
  const seen = { requests: [] as string[][], asked: [] as string[][], unknown: [] as string[], restoreFailed: false };
  const world = { coins, refuse: 0, failSave: false };
  const certified = new Map(rows.flatMap(({ outputs }, index) => outputs.map((output, at): [string, Certified | null] => [`${sendId(index)}:${at}`, output])));
  class Scan {
    startHeadOnly() {}
    next() { return '{"kind":"done"}'; }
    registrationVerifiedHead() {
      return JSON.stringify({ network: "development", chain_id: chain, finalized: { height: HEAD, cut_id: id(1), state_root: id(2), validator_set_id: id(3) } });
    }
    free() {}
  }
  const wasm = {
    PrivateScan: Scan,
    validateManifest: (text: string) => text,
    inspectTransaction: (bytes: Uint8Array) => {
      const index = bytes[1]! * 256 + bytes[2]!;
      const row = rows[index]!;
      return JSON.stringify({ transaction_id: sendId(index), body: {
        transaction_id: sendId(index), chain_id: chain, valid_from_height: "40", valid_until_height: row.until.toString(),
        inputs: row.inputs.map((key) => ({ transaction_id: key.slice(0, 96), output_index: Number(key.slice(97)) })),
        outputs: row.outputs.map(() => ({ address: "dtrai1own", amount: "100" })),
      } });
    },
    verifyFinalizedUtxoPresence: () => {},
    readFinalizedUtxoSelection: (_request: string, text: string) => {
      const { amount = "100", created = 50, source = "regular" } = JSON.parse(JSON.parse(text).proofs[0].record) as Certified;
      return JSON.stringify([{ amount, created_finalized_height: String(created), source }]);
    },
  } as unknown as Bindings;
  const journal = { chainId: chain, async unknown() { return null; }, async retainUnknown(entry: OpenTransfer) { seen.unknown.push(entry.transactionId); } };
  const state = {
    wasm, network: "development", open, session: () => undefined, journal: () => journal, coinHeight: () => world.coins ?? undefined, closed: () => false,
    assertOpen() { if (seen.restoreFailed) throw new Error("restore required"); },
    async save() { if (world.failSave) throw new Error("the disk is full"); },
    async beforeSubmit() {},
    claimOwned() {},
    releaseOwned(owner: string, keys: readonly string[]) { for (const key of keys) if (claims.get(key) === owner) claims.delete(key); },
    failRestore() { seen.restoreFailed = true; },
  } as unknown as PublicWalletState;
  const client = {
    node: { info: async () => ({ finalized: { height: HEAD } }) },
    transactions: { async statuses(ids: string[]) {
      seen.asked.push(ids);
      return { api_version: 1, unknown: [], statuses: ids.map((transaction_id) => {
        const { lifecycle, height } = rows[Number.parseInt(transaction_id, 16) - 0x1000]!.status;
        return { transaction_id, lifecycle, finalized_cut: height === null ? null : { height } };
      }) };
    } },
    proofs: { async utxoPresence(_anchor: unknown, outpoints: { transaction_id: string; output_index: number }[]) {
      const keys = outpoints.map((point) => `${point.transaction_id}:${point.output_index}`);
      seen.requests.push(keys);
      if (seen.requests.length === world.refuse) throw new Error("the proof was refused");
      return { network: "development", chain_id: chain, proofs: keys.map((key) => {
        const output = certified.get(key);
        return { record: output ? JSON.stringify(output) : null };
      }) };
    } },
  } as unknown as TenraiClient;
  const root = testFinality({}) as InstanceType<Bindings["WalletRoot"]>;
  const evidence = new PublicSendEvidence(state, { wasm, network: "development", account: 0, root: () => root, genesis: () => undefined });
  return { open, claims, seen, world, state, client, evidence, left: () => [...open.keys()] };
}

test("a final transfer frees its inputs before its expiry, once the wallet's coins include its cut", async () => {
  const c = fixture([{}], 49);
  assert.deepEqual(await c.evidence.reconcile(c.client), []);
  assert.deepEqual(c.seen.requests, []);
  c.world.coins = 50;
  assert.deepEqual(await c.evidence.reconcile(c.client), [sendId(0)]);
  assert.equal(c.open.size, 0);
  assert.equal(c.claims.size, 0);
  assert.deepEqual(c.seen.unknown, []);
});

test("a whole round closes in one pass, eight transfers per request", async () => {
  const c = fixture(Array.from({ length: 64 }, () => ({})));
  assert.equal((await c.evidence.reconcile(c.client)).length, 64);
  assert.deepEqual(c.seen.requests.map((keys) => keys.length), Array(8).fill(8));
  assert.equal(c.seen.asked.length, 1);
  assert.equal(c.claims.size, 0);
});

test("only transfers reported final in a verified cut are asked about", async () => {
  const c = fixture([
    { status: { lifecycle: "registered", height: null } },
    { status: { lifecycle: "finalized", height: null } },
    { status: { lifecycle: "finalized", height: HEAD + 1 } },
    { status: { lifecycle: "failed", height: 50 } },
  ], HEAD + 5);
  assert.deepEqual(await c.evidence.reconcile(c.client), []);
  assert.deepEqual(c.seen.requests, []);
  assert.equal(c.open.size, 4);
});

test("a reported finality without a certified output closes nothing and is not asked about again before expiry", async () => {
  const c = fixture([{ outputs: [null, null] }]);
  assert.deepEqual(await c.evidence.reconcile(c.client), []);
  assert.equal(c.seen.requests.length, 2);
  assert.deepEqual(await c.evidence.reconcile(c.client), []);
  assert.equal(c.seen.requests.length, 2);
  assert.equal(c.open.size, 1);
  assert.equal(c.claims.size, 1);
});

test("a certified output that differs from the signed transfer closes nothing, the intact one beside it closes", async () => {
  for (const output of [{ amount: "101" }, { source: "coinbase" }, { created: 39 }, { created: 101 }]) {
    const c = fixture([{ outputs: [output] }, {}]);
    assert.deepEqual(await c.evidence.reconcile(c.client), [sendId(1)]);
    assert.deepEqual(c.left(), [sendId(0)]);
    const alone = fixture([{ outputs: [output] }]);
    await assert.rejects(alone.evidence.reconcile(alone.client), /differs from its signed transfer/);
    assert.equal(alone.claims.size, 1);
  }
});

test("any remaining output settles a transfer, and a final one settles the own transfers it spent from", async () => {
  const spent = fixture([{ outputs: [null, {}] }]);
  assert.deepEqual(await spent.evidence.reconcile(spent.client), [sendId(0)]);
  const chained = fixture([{ outputs: [null] }, { inputs: [`${sendId(0)}:0`] }]);
  assert.deepEqual(new Set(await chained.evidence.reconcile(chained.client)), new Set([sendId(0), sendId(1)]));
  assert.equal(chained.seen.requests.length, 1);
});

test("an expired transfer that is final never ends as an unknown outcome", async () => {
  const c = fixture([{ until: 55n }], null);
  assert.deepEqual(await c.evidence.reconcile(c.client), []);
  assert.equal(c.claims.size, 1, "the coins were not read yet");
  c.world.coins = HEAD;
  assert.deepEqual(await c.evidence.reconcile(c.client), [sendId(0)]);
  assert.deepEqual(c.seen.unknown, []);
  const lost = fixture([{ until: 55n, outputs: [null] }]);
  assert.deepEqual(await lost.evidence.reconcile(lost.client), [sendId(0)]);
  assert.deepEqual(lost.seen.unknown, [sendId(0)]);
});

test("a refused proof keeps what earlier ones closed and leaves the rest for the next pass", async () => {
  const c = fixture(Array.from({ length: 12 }, () => ({})));
  c.world.refuse = 2;
  assert.equal((await c.evidence.reconcile(c.client)).length, 8);
  assert.equal(c.open.size, 4);
  assert.equal((await c.evidence.reconcile(c.client)).length, 4);
  assert.equal(c.claims.size, 0);
});

test("an uncertain closure write keeps the transfers and stops spending", async () => {
  const c = fixture([{}, {}]);
  c.world.failSave = true;
  await assert.rejects(c.evidence.reconcile(c.client), /closure write is uncertain/);
  assert.equal(c.open.size, 2);
  assert.equal(c.claims.size, 2);
  assert.equal(c.seen.restoreFailed, true);
});

test("a submission whose answer is lost after the transfer became final reports it as final", async () => {
  const c = fixture([{}]);
  const entry = c.open.get(sendId(0))!;
  const transactions = { ...c.client.transactions, async submit() { await c.evidence.reconcile(c.client); throw new Error("the answer was lost"); },
    async status() { throw new Error("the answer was lost"); } };
  assert.equal(await submitPublic(c.state, { ...c.client, transactions } as unknown as TenraiClient, entry), "finalized");
  assert.equal(c.open.size, 0);
});
