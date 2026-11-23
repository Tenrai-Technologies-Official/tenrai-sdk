import { testOutcomes } from "./support/outcomes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { PrivateSends, type PrivateSend, type PrivateSendEvidence } from "../src/wallet/private-sends.ts";
import { openSavedSends } from "../src/wallet/private-send-records.ts";
import type { PrivateNotesStore } from "../src/wallet/private-notes.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";

const DIGEST = "ab".repeat(48);
const CUT = "cd".repeat(48);
function prepared(fields: Partial<PrivateSend> = {}): PrivateSend {
  return { digest: DIGEST, kind: "transfer", route: "transfers", amountAtoms: "500", feeAtoms: "7", validUntil: 400,
    sources: [3, 9], inputs: [], to: "dtrai1recipient", stage: "sending", time: 1000, ownNoteCommitments: ["88".repeat(48)], frameHex: "f077", ...fields };
}
function memory() {
  const rows = new Map<string, Uint8Array>();
  let failed = false;
  const store: PrivateNotesStore = { outcomes:testOutcomes(),
    id:"journal-memory",
    async read(name) { return rows.get(name)?.slice() ?? null; },
    async write(name, value) { if (failed) throw new Error("disk write failed"); rows.set(name, value.slice()); },
  };
  return { store, rows, fail: (value: boolean) => { failed = value; } };
}
const sealer = { sealSends: (bytes: Uint8Array) => bytes.slice(), openSends: (bytes: Uint8Array) => bytes.slice() };

/** The journal tests inject a proof oracle; genuine certificate verification is exercised by the Rust/WASM tests. */
async function context() {
  const saved = memory();
  let post: "ack" | "lost" | "refuse" = "ack";
  let known: number | null = null;
  const frames: string[] = [];
  let verifiedHeight = 100;
  let notes = [3, 9];
  let accepted = true;
  let unspent = false;
  const { fetch } = routedFetch({
    "POST /v1/private/transfers": ({ body }) => {
      frames.push((body as { bytes: string }).bytes);
      if (post === "lost") throw new Error("lost ACK");
      if (post === "refuse") return json({ api_version: 1, code: "conflict", message: "note_spent", reason: "note_spent" }, 409);
      return json({ api_version: 1, id: DIGEST });
    },
    [`GET /v1/private/statements/${DIGEST}`]: () => known === null ? apiError(404, "not_found", "unknown") : json({ height: known }),
  });
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch, retries: 0 });
  const evidence: PrivateSendEvidence = { assertFinality:async()=>{},
    validate: () => {},
    sourcesUnspent: (entry) => verifiedHeight > entry.validUntil && entry.sources.every((source) => notes.includes(source)),
    pending: () => undefined,
    snapshot: () => ({ height: verifiedHeight, notes }),
    execution: async (entry, height) => {
      assert.equal(entry.frameHex, "f077");
      if (!accepted) throw new Error("the exact statement has no valid inclusion proof");
      return { digest: entry.digest, class: entry.kind, height, cut_id: CUT };
    },
    inputsUnspent: async () => unspent,
  };
  const reopen = async () => { const value = await PrivateSends.open(client, saved.store, sealer); value.useEvidence(evidence); return value; };
  return { ...saved, frames, reopen, evidence, sends: await reopen(),
    post: (value: typeof post) => { post = value; }, known: (value: number | null) => { known = value; },
    height: (value: number) => { verifiedHeight = value; }, notes: (value: number[]) => { notes = value; },
    proof: (value: boolean) => { accepted = value; }, unspent: (value: boolean) => { unspent = value; } };
}

test("lost ACK then409 then404 and restart preserve one original frame and its reservations", async () => {
  const c = await context();
  c.post("lost");
  await c.sends.send(prepared());
  c.post("refuse");
  await c.sends.check(100);
  assert.equal(c.sends.list()[0]?.stage, "needs_review");
  assert.deepEqual(c.frames, ["f077", "f077"]);
  const again = await c.reopen();
  assert.deepEqual(again.reservedNotes(), [3, 9]);
  assert.equal(again.list()[0]?.attempted, true);
  await again.check(100);
  assert.equal(c.frames.length, 2, "review pauses automatic submission without dropping the payment");
  c.post("ack");
  await again.retry(DIGEST);
  assert.deepEqual(c.frames, ["f077", "f077", "f077"]);
  c.known(77);
  c.proof(false);
  await again.check(100);
  assert.equal(again.list().length, 1, "a mere reported final height cannot free funds");
  c.proof(true);
  assert.equal((await again.check(100))[0]?.outcome, "final");
  assert.equal(again.list().length, 0);
});

test("a pre-POST persistence failure makes no request and closes the journal until it is reopened", async () => {
  const c = await context();
  c.fail(true);
  await assert.rejects(c.sends.send(prepared()), /disk write failed/);
  assert.deepEqual(c.frames, []);
  assert.throws(() => c.sends.reservedNotes(), /reopen this store/);
  c.fail(false);
  const reopened = await c.reopen();
  assert.deepEqual(reopened.list(), [], "a frame whose write failed was never durable");
  assert.deepEqual(c.frames, []);
  await reopened.send(prepared());
  assert.deepEqual(c.frames, ["f077"]);
  assert.deepEqual(reopened.reservedNotes(), [3, 9]);
});

test("same digest cannot replace a stored proof or release its source leaves", async () => {
  const c = await context();
  await c.sends.send(prepared());
  await assert.rejects(c.sends.send(prepared({ frameHex: "f078" })), /cannot replace/);
  await assert.rejects(c.sends.send(prepared({ sources: [11, 12] })), /cannot replace/);
  const publicCopy = c.sends.list()[0]!;
  publicCopy.sources.length = 0;
  publicCopy.frameHex = "00";
  assert.deepEqual(c.sends.reservedNotes(), [3, 9]);
  assert.equal(c.sends.list()[0]?.frameHex, "f077");
  assert.equal(c.frames.length, 1);
});

test("a raw future tip and equality cannot expire or resubmit; verified unused sources can expire later", async () => {
  const c = await context();
  await c.sends.send(prepared());
  await c.sends.check(Number.MAX_SAFE_INTEGER);
  assert.equal(c.sends.list().length, 1);
  c.height(400);
  const attempts = c.frames.length;
  await c.sends.check(400);
  assert.equal(c.frames.length, attempts);
  assert.equal(c.sends.list().length, 1);
  c.height(401);
  c.notes([3]);
  await c.sends.check(401);
  assert.equal(c.sends.list()[0]?.stage, "needs_review", "unknown spent input is not attributed to this payment");
  c.notes([3, 9]);
  assert.equal((await c.sends.check(401))[0]?.outcome, "expired");
  assert.equal(c.sends.list().length, 0);
});

test("damaged, truncated or invalid sealed pending rows fail closed; absence remains distinct", async () => {
  for (const text of ["", "{", "null", "{}", JSON.stringify({ version:1, entries: [{}], done: [], nextLeaf: null, expected: [] }),
    JSON.stringify({ version:1, entries: [prepared({ frameHex: "FF" })], done: [], nextLeaf: null, expected: [] })]) {
    const sealed = new TextEncoder().encode(text);
    assert.throws(() => openSavedSends(sealed, (bytes) => bytes.slice()));
    assert.equal(new TextDecoder().decode(sealed), text, "failed decode preserves the stored bytes");
  }
  const old = prepared();
  delete old.attempted;
  const valid = new TextEncoder().encode(JSON.stringify({ version:1, entries: [old], done: [], nextLeaf: null, expected: [] }));
  assert.equal(openSavedSends(valid, (bytes) => bytes.slice()).entries[0]?.attempted, true);
  const c = await context();
  assert.deepEqual(c.sends.list(), []);
});

test("journal capacity is checked before adding a new frame or sending it", async () => {
  const saved = memory();
  let posts = 0;
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", target: "node", retries: 0, fetch: (async () => {
    posts += 1;
    return apiError(400, "invalid_request", "refused for review");
  }) as typeof fetch });
  const sends = await PrivateSends.open(client, saved.store, sealer);
  sends.useEvidence({ assertFinality:async()=>{}, validate: () => {}, pending: () => undefined, snapshot: () => ({ height: 100, notes: [3, 9] }),
    sourcesUnspent: () => false, inputsUnspent: async () => false, execution: async () => { throw new Error("unused"); } });
  for (let index = 0; index < 64; index += 1) {
    await assert.rejects(sends.send(prepared({ digest: index.toString(16).padStart(96, "0"), sources: [100 + 2 * index, 101 + 2 * index],
      ownNoteCommitments: [(index + 1).toString(16).padStart(96, "7")] })), /refused for review/);
  }
  assert.equal(sends.list().length, 64);
  assert.equal(posts, 64);
  const before = saved.rows.get("sends")!.slice();
  await assert.rejects(sends.send(prepared({ digest: "ef".repeat(48) })), /pending private-send record is full/);
  assert.equal(sends.list().length, 64);
  assert.equal(posts, 64);
  assert.deepEqual(saved.rows.get("sends"), before);
});
