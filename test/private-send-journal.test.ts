import { testOutcomes } from "./support/outcomes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TenraiClient } from "../src/client.ts";
import type { PrivateNotesStore } from "../src/wallet/private-notes.ts";
import { PrivateSends, type PrivateSend } from "../src/wallet/private-sends.ts";
import { encodeSavedSends, openSavedSends, sendRecord, validateOwnNoteCommitments, type SavedSends } from "../src/wallet/private-send-records.ts";

const DIGEST = "ab".repeat(48);
const SECOND = "ac".repeat(48);
const OWN = "cd".repeat(48);
const OTHER = "de".repeat(48);
const THIRD = "ef".repeat(48);
const FRAME = "ff01";
// These tests isolate durable journal scheduling; Core tests decrypt real capsule outputs.
const sealer = { sealSends: (bytes: Uint8Array) => bytes.slice(), openSends: (bytes: Uint8Array) => bytes.slice() };
function entry(fields: Partial<PrivateSend> = {}): PrivateSend {
  return { digest: DIGEST, kind: "transfer", route: "transfers", amountAtoms: "10", feeAtoms: "1", validUntil: 100,
    sources: [1, 2], inputs: [], to: null, stage: "sending", time: 1, ownNoteCommitments: [OWN], frameHex: FRAME, ...fields };
}
const row = (note: string | number, noteCommitment: string, valueAtoms = 5n) => ({ note, noteCommitment, valueAtoms });
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

class Fixture {
  sends!: PrivateSends;
  bytes: Uint8Array | null = null;
  outcomes = testOutcomes();
  barrier: Promise<void> | null = null;
  onWrite = () => {};
  failBefore = false;
  failAfter = false;
  posts: string[] = [];
  known = new Map<string, number>();
  frames = new Map<string, string>();

  async reopen(): Promise<void> {
    this.sends?.close();
    const store = { outcomes:this.outcomes,
      read: async () => this.bytes?.slice() ?? null,
      write: async (_name: string, bytes: Uint8Array) => {
        if (this.failBefore) throw new Error("disk failure before commit");
        this.bytes = bytes.slice(); this.onWrite();
        if (this.barrier) await this.barrier;
        if (this.failAfter) throw new Error("disk failure after commit");
      },
    } as unknown as PrivateNotesStore;
    const client = { privateTransfers: {
      submitTransfer: async (frame: string) => { this.posts.push(frame); return { id: this.frames.get(frame) }; },
      submitEnter: async (frame: string) => { this.posts.push(frame); return { id: this.frames.get(frame) }; },
      statement: async (digest: string) => ({ height: this.known.get(digest) ?? null }),
    } } as unknown as TenraiClient;
    this.sends = await PrivateSends.open(client, store, sealer);
    this.sends.useEvidence({ assertFinality:async()=>{}, validate: () => {}, sourcesUnspent: () => false,
      pending: () => undefined, snapshot: () => ({ height: 80, notes: [1, 2] }),
      execution: async (entry, height) => ({ digest: entry.digest, class: entry.kind, height, cut_id: DIGEST }),
      inputsUnspent: async () => false });
  }
  async send(value: PrivateSend) { this.frames.set(value.frameHex, value.digest); return this.sends.send(value); }
  recent() { return this.sends.recent(); }
  async saved() { assert.ok(this.bytes); return openSavedSends(this.bytes, (bytes) => bytes.slice()); }
  async seed(value: SavedSends) { this.bytes = encodeSavedSends(value); }
}
async function fixture() { const fx = new Fixture(); await fx.reopen(); return fx; }
function validateOutputs(outputs: string[], value: PrivateSend) {
  const checked = sendRecord(value);
  validateOwnNoteCommitments({ output_commitments: outputs }, checked);
}
test("equal-value payments stay visible while only the exact own commitment is suppressed", async () => {
  const fx = await fixture();
  assert.equal(await fx.sends.noteArrivalCursor("10"), null);
  await fx.send(entry());
  assert.equal(await fx.sends.noteArrivalCursor("12"), "10");
  const page = [row(10, OTHER), row(11, OWN)];
  const arrivals = await fx.sends.noteArrivals(80, page);
  assert.equal(arrivals.length, 1);
  assert.equal(arrivals[0]?.amountAtoms, "5");
  assert.equal((await fx.sends.noteArrivals(80, page)).length, 0);
  await fx.sends.finishNoteArrivals("12", 80);
  await fx.reopen();
  assert.equal(await fx.sends.noteArrivalCursor("12"), "12");
  assert.equal((await fx.sends.noteArrivals(80, page)).length, 0);
  assert.equal(fx.recent().filter((record) => record.kind === "received").length, 1);
});

test("a write acknowledgement precedes cache publication, holds and POST", async () => {
  const fx = await fixture();
  const started = gate();
  const acknowledged = gate();
  fx.onWrite = () => started.resolve();
  fx.barrier = acknowledged.promise;
  const pending = fx.send(entry());
  await started.promise;
  assert.equal(fx.sends.list().length, 0);
  assert.equal(fx.posts.length, 0);
  acknowledged.resolve();
  await pending;
  assert.equal(fx.posts.length, 1);
  assert.equal(fx.sends.list().length, 1);
  assert.deepEqual(fx.sends.reservedNotes(), [1, 2]);
});

for (const afterCommit of [false, true]) test(`an uncertain ${afterCommit ? "postcommit" : "precommit"} write refuses further spending until reopen`, async () => {
  const fx = await fixture();
  fx.failBefore = !afterCommit;
  fx.failAfter = afterCommit;
  await assert.rejects(fx.send(entry()), /disk failure/);
  assert.equal(fx.posts.length, 0);
  assert.equal(fx.sends.list().length, 0);
  assert.throws(() => fx.sends.reservedNotes(), /unknown.*reopen/i);
  await assert.rejects(fx.sends.noteArrivalCursor("0"), /unknown.*reopen/i);
  fx.failBefore = fx.failAfter = false;
  await fx.reopen();
  assert.equal(fx.sends.list().length, afterCommit ? 1 : 0);
  assert.equal(fx.posts.length, 0);
  if (afterCommit) assert.equal(fx.sends.list()[0]?.frameHex, FRAME);
});

test("concurrent arrival pages commit in order and retain both payments across reopen", async () => {
  const fx = await fixture();
  await fx.sends.noteArrivalCursor("0");
  await Promise.all([fx.sends.noteArrivals(80, [row(0, OTHER)]), fx.sends.noteArrivals(80, [row(1, THIRD)])]);
  await fx.reopen();
  assert.equal(await fx.sends.noteArrivalCursor("2"), "2");
  assert.equal(fx.recent().filter((record) => record.kind === "received").length, 2);
});

test("overlapping concurrent prepared statements reserve inputs once before any POST", async () => {
  const fx = await fixture();
  const outcomes = await Promise.allSettled([fx.send(entry()), fx.send(entry({ digest: SECOND, frameHex: "ff02", ownNoteCommitments: [THIRD] }))]);
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  assert.equal(fx.posts.length, 1);
  await fx.reopen();
  assert.equal(fx.sends.list().length, 1);
});

test("certified execution retires unseen spent change only after a completed scan", async () => {
  const fx = await fixture();
  await fx.sends.noteArrivalCursor("0");
  await fx.send(entry());
  await fx.sends.finishNoteArrivals("10", 80);
  assert.deepEqual((await fx.saved()).expected, [{ id: OWN, finalizedHeight: null, closedAtHeight:null }]);
  fx.known.set(DIGEST, 70);
  await fx.sends.check(80);
  assert.equal(fx.sends.list().length, 0);
  assert.deepEqual((await fx.saved()).expected, [{ id: OWN, finalizedHeight: 70, closedAtHeight:null }]);
  await fx.sends.finishNoteArrivals("10", 80);
  await fx.reopen();
  assert.deepEqual((await fx.saved()).expected, []);
});

test("a full expected-output journal refuses a new send without dropping prior commitments", async () => {
  const fx = await fixture();
  const expected = Array.from({ length: 1024 }, (_, index) => ({ id: index.toString(16).padStart(96, "0"), finalizedHeight: null, closedAtHeight:null }));
  await fx.seed({ version: 1, entries: [], done: [], nextLeaf: "0", expected });
  await fx.reopen();
  await assert.rejects(fx.send(entry()), /scan.*pending private outputs/i);
  assert.equal(fx.posts.length, 0);
  assert.deepEqual((await fx.saved()).expected, expected);
});

test("the write actor refuses excess queued operations without unbounded retention", async () => {
  const fx = await fixture();
  const started = gate();
  const acknowledged = gate();
  fx.onWrite = () => started.resolve();
  fx.barrier = acknowledged.promise;
  const first = fx.sends.noteArrivalCursor("0");
  await started.promise;
  const queued = Array.from({ length: 7 }, () => fx.sends.noteArrivalCursor("0"));
  await assert.rejects(fx.sends.noteArrivalCursor("0"), /busy/i);
  acknowledged.resolve();
  await Promise.all([first, ...queued]);
});

test("global arrival cursors preserve full u64 precision and reject rewind, disorder and oversized pages", async () => {
  const fx = await fixture();
  const first = "9007199254740992";
  await fx.sends.noteArrivalCursor(first);
  const arrivals = await fx.sends.noteArrivals(80, [row(first, OTHER)]);
  assert.equal(arrivals.length, 1);
  await fx.reopen();
  assert.equal(await fx.sends.noteArrivalCursor("9007199254740993"), "9007199254740993");
  await assert.rejects(fx.sends.finishNoteArrivals(first, 80), /backwards/i);
  await assert.rejects(fx.sends.noteArrivals(80, [row("9007199254740995", OTHER), row("9007199254740994", THIRD)]), /ordered/i);
  await assert.rejects(fx.sends.noteArrivals(80, Array.from({ length: 129 }, (_, index) => row(index, OTHER))), /page/i);
  await assert.rejects(fx.sends.noteArrivalCursor("18446744073709551617"));
});

test("own-output metadata must name distinct outputs of the exact inspected frame", () => {
  validateOutputs([OWN, OTHER], entry());
  assert.throws(() => validateOutputs([OTHER, THIRD], entry()));
  assert.throws(() => validateOutputs([OWN, OWN], entry()));
  assert.throws(() => validateOutputs([OWN], entry({ ownNoteCommitments: [OWN, OWN] })));
  assert.throws(() => validateOutputs([OWN], entry({ ownNoteCommitments: ["5"] })));
});

for (const inputKind of ["sources", "inputs"] as const) for (const answer of ["false", "reject", "true", "truthy", "throw"] as const) {
  test(`expired ${inputKind} wait for an authenticated ${answer} result before releasing reservations`, async () => {
    const fx = await fixture();
    const point = `${"01".repeat(48)}:0`;
    const value = inputKind === "inputs" ? entry({ kind: "enter", route: "enters", sources: [], inputs: [point], ownNoteCommitments: [] }) : entry();
    await fx.send(value);
    const called = gate();
    const answered = gate();
    const verify = () => {
      called.resolve();
      if (answer === "throw") throw new Error("local inventory verifier failed synchronously");
      return answered.promise.then(() => {
        if (answer === "reject") throw new Error("local inventory verification rejected");
        return answer === "true" ? true : answer === "truthy" ? "yes" as unknown as boolean : false;
      });
    };
    fx.sends.useEvidence({ assertFinality:async()=>{}, validate: () => {}, pending: () => undefined, snapshot: () => ({ height: 101 }),
      sourcesUnspent: inputKind === "sources" ? verify : () => false,
      inputsUnspent: inputKind === "inputs" ? verify : async () => false,
      execution: async () => { throw new Error("no execution proof was supplied"); } });
    const checking = fx.sends.check(101);
    await called.promise;
    if (answer !== "throw") {
      assert.equal(fx.sends.list().length, 1, "a pending Promise is not authenticated unspent evidence");
      assert.equal((await fx.saved()).entries.length, 1);
      if (inputKind === "sources") assert.deepEqual(fx.sends.reservedNotes(), [1, 2]);
      else assert.deepEqual([...fx.sends.reservedInputs()], [point]);
    }
    answered.resolve();
    const outcomes = await checking;
    const released = answer === "true";
    assert.equal(fx.sends.list().length, released ? 0 : 1);
    assert.equal((await fx.saved()).entries.length, released ? 0 : 1);
    assert.equal(outcomes.some((row) => row.outcome === "expired"), released);
    if (!released) {
      assert.equal(fx.sends.list()[0]?.frameHex, FRAME);
      assert.equal(fx.sends.list()[0]?.stage, "needs_review");
    }
  });
}
