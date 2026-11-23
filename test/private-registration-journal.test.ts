import {testFinality} from "./support/finality.ts";
import { testOutcomes } from "./support/outcomes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { PrivateSends, type PrivateSend, type PrivateSendEvidence } from "../src/wallet/private-sends.ts";
import { privateSendEvidence, validateStatementSend, type StatementScan } from "../src/wallet/private-send-evidence.ts";
import { sendRecord, sendSnapshot } from "../src/wallet/private-send-records.ts";
import { registrationRequest } from "../src/wallet/private-registration.ts";
import { registrationContext, registrationHead } from "../src/wallet/private-registration-context.ts";
import type { Bindings } from "../src/wallet/runtime.ts";
import type { PrivateNotesStore } from "../src/wallet/private-notes.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";

const TX = "ab".repeat(48), FRAME = "cd".repeat(48), INPUT = "ef".repeat(48);
function entry(): PrivateSend {
  return { digest: TX, kind: "private_register", route: "registrations", amountAtoms: "0", feeAtoms: "7", validUntil: 400,
    sources: [], inputs: [`${INPUT}:0`], to: "dtrai1owner", stage: "sending", time: 1, ownNoteCommitments: [], frameHex: "f077",
    registration: { frameId: FRAME, inputAmountAtoms: ["1000"], maximumFeeAtoms: "9" } };
}

test("paid registration metadata and reservations are checked against the exact native frame", () => {
  const scan = { registrationFrameInfo(frame: string, metadata: string) {
    assert.equal(frame, "f077"); assert.deepEqual(JSON.parse(metadata), { input_amount_atoms: ["1000"], maximum_fee_atoms: "9" });
    return JSON.stringify({ class: "private_register", digest: TX, frame_id: FRAME, fee_atoms: "7", owner: "dtrai1owner", valid_from_height: 1,
      valid_until_height: 400, output_commitments: [], inputs: [{ transaction_id: INPUT, output_index: 0 }] });
  } } as unknown as StatementScan;
  assert.deepEqual(validateStatementSend(scan, entry()), { from: 1, until: 400 });
  assert.throws(() => validateStatementSend(scan, { ...entry(), feeAtoms: "8" }), /metadata changed/);
  assert.throws(() => validateStatementSend(scan, { ...entry(), inputs: [`${INPUT}:1`] }), /reservations/);
  const original = sendRecord(entry());
  const copy = sendSnapshot(original);
  copy.registration!.inputAmountAtoms[0] = "1";
  assert.deepEqual(original.registration?.inputAmountAtoms, ["1000"]);
  assert.throws(() => sendRecord({ ...entry(), registration: { ...entry().registration, maximumFeeAtoms: "0" } }), /metadata/);
  assert.throws(() => sendRecord({ ...entry(), sources: [3] }), /damaged/);
});

async function context() {
  let stored: Uint8Array | null = null;
  let failStorage = false, lost = false, proof = false, unspent = false, halted=false;
  let known: number | null | undefined;
  let height = 100;
  const frames: string[] = [], events: string[] = [];
  const store: PrivateNotesStore = { id:"registration-journal-tests",outcomes:testOutcomes(),
    async read() { return stored?.slice() ?? null; },
    async write(_name, bytes) { if (failStorage) throw new Error("storage failed"); events.push("durable"); stored = bytes.slice(); },
  };
  const { fetch } = routedFetch({
    "POST /v1/private/registrations": ({ body }) => {
      events.push("post"); assert.ok(stored); frames.push((body as { bytes: string }).bytes);
      if (lost) throw new Error("lost ACK");
      return json({ api_version: 1, id: FRAME });
    },
    [`GET /v1/transactions/${TX}/status`]: () => known === undefined ? apiError(404, "not_found", "unknown") : json({
      transaction_id: TX, lifecycle: known === null ? "processing" : "finalized", failure: null,
      finalized_cut: known === null ? null : { height: known },
    }),
  });
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch, retries: 0 });
  const evidence: PrivateSendEvidence = { assertFinality:async()=>{if(halted)throw new Error("verified finality halted");},
    validate: (value) => { assert.equal(value.kind, "private_register"); assert.equal(value.registration?.frameId, FRAME); },
    pending: () => undefined, snapshot: () => ({ height, notes: [] }), sourcesUnspent: () => { throw new Error("registration has public inputs"); },
    inputsUnspent: async () => unspent,
    execution: async (value, at) => { if (!proof) throw new Error("unproven funding execution"); return { digest: value.digest, class: value.kind, height: at, cut_id: FRAME }; },
  };
  const reopen = async () => { const sends = await PrivateSends.open(client, store, { sealSends: (b) => b.slice(), openSends: (b) => b.slice() }); sends.useEvidence(evidence); return sends; };
  return { halt:()=>{halted=true;},sends: await reopen(), reopen, frames, events,
    fail: () => { failStorage = true; }, lost: () => { lost = true; }, known: (at: typeof known) => { known = at; },
    prove: () => { proof = true; }, expire: () => { height = 401; }, unspent: () => { unspent = true; } };
}

test("a complete registration is durable before POST and uses separate frame and funding identities", async () => {
  const c = await context();
  await c.sends.send(entry());
  const post = c.events.indexOf("post");
  assert.ok(post > 0 && c.events.slice(0, post).every((event) => event === "durable"), JSON.stringify(c.events));
  assert.equal(c.sends.list()[0]?.stage, "pool", "the ACK is the frame ID, not the funding TXID");
  assert.deepEqual(c.frames, ["f077"]);
  c.known(77);
  await c.sends.check(100);
  assert.equal(c.sends.list()[0]?.stage, "needs_review", "bare transaction finality is only a proof locator");
  assert.ok(c.sends.reservedInputs().has(`${INPUT}:0`));
  c.prove();
  assert.equal((await c.sends.check(100))[0]?.outcome, "final");
  assert.equal(c.sends.reservedInputs().size, 0);
});

test("lost registration ACK and restart retain the exact full frame and every funding input", async () => {
  const c = await context(); c.lost();
  await c.sends.send(entry());
  const restored = await c.reopen();
  assert.equal(restored.list()[0]?.frameHex, "f077");
  assert.ok(restored.reservedInputs().has(`${INPUT}:0`));
  await restored.check(100);
  assert.deepEqual(c.frames, ["f077", "f077"]);
  c.expire(); await restored.check(401);
  assert.ok(restored.reservedInputs().has(`${INPUT}:0`), "expiry alone does not authenticate the current UTXO state");
  c.unspent();
  assert.equal((await restored.check(401))[0]?.outcome, "expired");
});

test("a failed registration write cannot POST and closes the journal until it is reopened", async () => {
  const c = await context(); c.fail();
  await assert.rejects(c.sends.send(entry()), /storage failed/);
  assert.deepEqual(c.frames, []);
  assert.throws(() => c.sends.reservedInputs(), /reopen this store/);
});

test("registration quotation requires a positive explicit cap and unavailable inputs never enter a request", () => {
  const coin = { transactionId: INPUT, outputIndex: 0, amount: 1000n, branch: "receive", index: 0 };
  const change = { branch: "receive" as const, index: 0 };
  assert.throws(() => registrationRequest({ maximumFeeAtoms: 0n, change }, [coin], 0), /Invalid/);
  assert.throws(() => registrationRequest({ maximumFeeAtoms: 9n, change, coins: [coin] }, [], 0), /unavailable/);
  const request = JSON.parse(registrationRequest({ maximumFeeAtoms: 9n, change }, [coin], 0));
  assert.equal(request.maximum_fee_atoms, "9"); assert.equal(request.coins.length, 1);
});

test("head-only registration checks cache the selected frontier and never fetch notes or nullifiers", async () => {
  let count = 2, remoteHeight = 1;
  const cursors: number[] = [];
  class Scan {
    phase = "done"; cursor = 0; freed = false; height = 0;
    startHeadOnly() { this.phase = "anchor"; }
    next() { return JSON.stringify({ kind: this.phase }); }
    takeAnchor(answer: string) { this.height = JSON.parse(answer).height; this.phase = "done"; }
    registrationVerifiedHead() { return JSON.stringify({ finalized: { height: this.height } }); }
    privateAddress() { return "dtrai1owner"; }
    beginRecords(owners: string) { assert.deepEqual(JSON.parse(owners), ["dtrai1owner"]); }
    recordsFrom() { return this.cursor < count ? BigInt(this.cursor) : undefined; }
    takeRecords(page: string) { this.cursor = JSON.parse(page).next; }
    free() { this.freed = true; }
  }
  const api = { privateTransfers: { anchor: async () => ({ height: remoteHeight }), records: async (options: { from: number; limit: number }) => {
    assert.deepEqual(Object.keys(options).sort(), ["from", "limit"]); cursors.push(options.from); remoteHeight = 200; return { next: count };
  } } } as unknown as TenraiClient;
  const wasm = { PrivateScan: Scan, privateRules: () => JSON.stringify({ validity_cuts: 360 }) } as unknown as Bindings;
  const root = testFinality({}) as InstanceType<Bindings["WalletRoot"]>;
  const first = await registrationContext(wasm, root, "development", 0, undefined, api, undefined, {});
  assert.equal(JSON.parse(first.registrationVerifiedHead()).finalized.height, 200, "fresh head after a long initial prefix");
  count = 4;
  const second = await registrationContext(wasm, root, "development", 0, undefined, api, undefined, {}, first);
  assert.equal(second, first); assert.deepEqual(cursors, [0, 2]);
  second.free();
});

test("cold paid submission and reconciliation use public evidence while main note evidence remains closed", async () => {
  let posts = 0, bridge = 0;
  const publicHead = { network: "development", chain_id: TX, params_hash: FRAME, protocol_version: 2,
    finalized: { height: 100, cut_id: FRAME, state_root: INPUT, validator_set_id: TX } };
  const main = {
    verifiedHead() { throw new Error("private recovery incomplete"); }, summary() { throw new Error("private recovery incomplete"); },
    registrationFrameInfo() { return JSON.stringify({ class: "private_register", digest: TX, frame_id: FRAME, fee_atoms: "7", owner: "dtrai1owner",
      valid_from_height: 1, valid_until_height: 400, output_commitments: [], inputs: [{ transaction_id: INPUT, output_index: 0 }] }); },
    statementFrameInfo() { return JSON.stringify({ class: "enter", digest: TX, valid_from_height: 1, valid_until_height: 400, output_commitments: [],
      inputs: [{ transaction_id: INPUT, output_index: 0 }] }); },
    statementProofRequest() { return JSON.stringify({ kind: "bridge", max_links: 1, after: (++bridge).toString(16).padStart(516, "0") }); },
    takeStatementBridge() {},
  } as unknown as StatementScan;
  const publicScan = {
    registrationVerifiedHead: () => JSON.stringify(publicHead), registrationProofRequest: () => JSON.stringify({ kind: "ready" }),
    verifyRegistrationExecution(_frame: string, metadata: string) {
      assert.deepEqual(JSON.parse(metadata), { input_amount_atoms: ["1000"], maximum_fee_atoms: "9" });
      return JSON.stringify({ digest: TX, class: "private_register", height: 77, cut_id: FRAME });
    },
  } as unknown as StatementScan;
  const client = { privateTransfers: {
    submitRegistration: async () => { posts += 1; return { api_version: 1, id: FRAME }; },
    finalizedCutProof: async () => ({}), cutItems: async () => ({}), finalityBridge: async () => ({}),
  }, cuts: { get: async () => ({}) }, transactions: { status: async () => ({ transaction_id: TX, lifecycle: "finalized", failure: null, finalized_cut: { height: 77 } }) } } as unknown as TenraiClient;
  const evidence = privateSendEvidence(main,client,{} as Bindings,()=>publicScan,undefined,async work=>work(0n));
  assert.equal(evidence.snapshot(entry()).height, 100);
  assert.throws(() => evidence.snapshot(), /private recovery incomplete/);
  const privateEntry = { ...entry(), kind: "enter", route: "enters", registration: undefined } as PrivateSend;
  await assert.rejects(evidence.execution(privateEntry, 77, new AbortController().signal), /next check/);
  assert.ok(evidence.pending("private"));
  assert.equal(evidence.pending("registration"), undefined, "the public proof has a distinct bounded tracker");
  const sends = await PrivateSends.open(client, { outcomes: testOutcomes(), read: async () => null, write: async () => {} },
    { sealSends: (b) => b.slice(), openSends: (b) => b.slice() });
  sends.useEvidence(evidence);
  await sends.send(entry());
  assert.equal(posts, 1, "an incomplete private balance cannot block the paid public POST");
  assert.equal((await sends.check(0, true))[0]?.outcome, "final");
  assert.equal(sends.reservedInputs().size, 0);
  assert.ok(evidence.pending("private"), "a public receipt does not replace an unfinished private proof");
});

test("transient public head failure preserves an existing proof context and frees a new failed context", async () => {
  let freed = 0;
  class Scan { startHeadOnly() {} next() { return JSON.stringify({ kind: "anchor" }); } free() { freed += 1; } }
  const wasm = { PrivateScan: Scan } as unknown as Bindings;
  const root = testFinality({}) as InstanceType<Bindings["WalletRoot"]>;
  const client = { privateTransfers: { anchor: async () => { throw new Error("network stopped"); } } } as unknown as TenraiClient;
  const existing = new Scan() as unknown as InstanceType<Bindings["PrivateScan"]>;
  await assert.rejects(registrationHead(wasm, root, "development", 0, undefined, client, {}, existing), /network stopped/);
  assert.equal(freed, 0, "an older authenticated pending proof remains resumable");
  await assert.rejects(registrationHead(wasm, root, "development", 0, undefined, client, {}), /network stopped/);
  assert.equal(freed, 1);
});

test("a registry tail that cannot catch the certified head fails within four passes before signing", async () => {
  let head = 0, polls = 0;
  class Scan {
    phase = "done"; height = 0;
    startHeadOnly() { this.phase = "anchor"; }
    next() { return JSON.stringify({ kind: this.phase }); }
    takeAnchor(answer: string) { this.height = JSON.parse(answer).height; this.phase = "done"; }
    privateAddress() { return "dtrai1owner"; } beginRecords() {} recordsFrom() { return undefined; }
    registrationVerifiedHead() { return JSON.stringify({ finalized: { height: this.height } }); } free() {}
  }
  const wasm = { PrivateScan: Scan, privateRules: () => JSON.stringify({ validity_cuts: 360 }) } as unknown as Bindings;
  const client = { privateTransfers: { anchor: async () => { polls += 1; head += 100; return { height: head }; } } } as unknown as TenraiClient;
  await assert.rejects(registrationContext(wasm,testFinality({}) as InstanceType<Bindings["WalletRoot"]>, "development", 0, undefined, client, undefined, {}), /could not catch/);
  assert.equal(polls, 5);
});


test("a post-prover finality halt refuses POST without releasing the retained registration original",async()=>{
  const c=await context();c.halt();
  await assert.rejects(c.sends.send(entry()),/verified finality halted/);
  assert.deepEqual(c.frames,[]);assert.equal(c.sends.list().length,1);
  assert.ok(c.sends.reservedInputs().has(INPUT+":0"));
});
