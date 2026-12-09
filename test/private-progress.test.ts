import { testFinality } from "./support/finality.ts";
import assert from "node:assert/strict";
import { memorySendsLease } from "./support/private-store.ts";
import { after, test } from "node:test";
import { steppedClock } from "./support/stepped-clock.ts";
import { TenraiClient } from "../src/index.ts";
import { PrivateNotes, type PrivateNotesStore } from "../src/wallet/private-notes.ts";
import type { PrivateSend } from "../src/wallet/private-sends.ts";
import type { Bindings } from "../src/wallet/runtime.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";

const A = "ab".repeat(48);
const B = "cd".repeat(48);
const H = "ef".repeat(48);
function entry(digest: string, frameHex: string, sources: number[]): PrivateSend {
  return { digest, kind: "transfer", route: "transfers", amountAtoms: "1", feeAtoms: "1", validUntil: 400,
    frameHex, sources, inputs: [], ownNoteCommitments: [], stage: "pool", time: 1, to: null };
}

const clock = steppedClock();
after(() => clock.restore());

/** Exercises real caller/store scheduling. Cryptographic certificates have separate native/WASM tests. */
class ProtocolFixture {
  progress = 0;
  target = 0;
  starts = 0;
  privateAddress(): string { return "dtrai1fixture"; }
  damaged(): boolean { return false; }
  rolledBackFrom(): undefined { return undefined; }
  start(): void { this.starts += 1; this.progress = 0; this.target = 0; }
  next(): string { return JSON.stringify({ kind: "done" }); }
  summary(): string { return JSON.stringify({ height: 1000, balance_atoms: "2",note_count:"2",note_cursor:"1000", notes: [{ note: 3, value_atoms: "1" }, { note: 9, value_atoms: "1" }] }); }
  pageAfter=-1n;pageLimit=128;
  inventoryRoots():string{return JSON.stringify({roots:[],sealed_byte_budget:"99999999"});}
  inventoryNext():string{return JSON.stringify({kind:"done"});}
  beginNotePage(after?:string,limit=128):void{this.pageAfter=after===undefined?-1n:BigInt(after);this.pageLimit=limit;}
  beginSources():void{}
  inventoryResult():string{return JSON.stringify({notes:[3,9].filter(note=>BigInt(note)>this.pageAfter).slice(0,this.pageLimit)
    .map(note=>({note,value_atoms:"1",note_commitment:note.toString(16).padStart(96,"0")})),next_note:null});}
  seal(): Uint8Array { return new Uint8Array([1]); }
  mark(): Uint8Array { return new Uint8Array([2]); }
  sealSends(value: Uint8Array): Uint8Array { return value.slice(); }
  openSends(value: Uint8Array): Uint8Array { return value.slice(); }
  free(): void {}
  statementFrameInfo(frame: string): string {
    return JSON.stringify({ digest: frame === "f077" ? A : B, class: "transfer", valid_from_height: 0, valid_until_height: 400, output_commitments:[],inputs: [] });
  }
  statementSourcesUnspent(): boolean { return false; }
  verifiedHead(): string { return JSON.stringify({ network: "development", chain_id: H, params_hash: H, protocol_version: 2,
    finalized: { height: 1000, cut_id: H, state_root: H, validator_set_id: H } }); }
  statementProofRequest(height: bigint): string {
    if (this.target !== Number(height)) { this.progress = 0; this.target = Number(height); }
    if (this.target === 78 || this.progress >= 130) return JSON.stringify({ kind: "ready" });
    return JSON.stringify({ kind: "bridge", after: this.progress.toString(16).padStart(516, "0"), max_links: 1 });
  }
  takeStatementBridge(answer: string): void { assert.equal(JSON.parse(answer).next, this.progress + 1); this.progress += 1; }
  verifyStatementExecution(frame: string, digest: string, kind: string): string {
    assert.equal(JSON.parse(this.statementFrameInfo(frame)).digest, digest);
    return JSON.stringify({ digest, class: kind, height: this.target, cut_id: H });
  }
}

test("a permanent missing-history reply permits fresh scan and other receipt work while retaining original holds", async () => {
  const scan = new ProtocolFixture();
  let pruned = false;
  const rows = new Map<string, Uint8Array>([["sends", new TextEncoder().encode(JSON.stringify({
    entries: [entry(A, "f077", [3, 9]), entry(B, "f078", [11, 12])], version:1,done: [],nextLeaf:"100",expected: [],
  }))]]);
  const store: PrivateNotesStore = {id:"progress-memory", acquireSendsLease: memorySendsLease(), async read(name) { return rows.get(name)?.slice() ?? null; }, async write(name, value) { rows.set(name, value.slice()); } };
  const { fetch, seen } = routedFetch({
    [`GET /v1/private/statements/${A}`]: () => json({ height: 77 }),
    [`GET /v1/private/statements/${B}`]: () => json({ height: 78 }),
    "GET /v1/finality/bridge": () => { clock.tick(); return pruned ? apiError(404, "not_found", "history not served") : json({ next: scan.progress + 1 }); },
    "GET /v1/finality/cuts/78": () => json({}), "GET /v1/cuts/78": () => json({}), "GET /v1/private/cuts/78": () => json({}),
  });
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch, retries: 0, requestsPerSecond: 0 });
  const wasm = { PrivateScan: function () { return scan; } } as unknown as Bindings;
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store });
  await notes.check(1000);
  assert.equal(scan.progress, 64);
  assert.equal(notes.onTheWay().length, 2);
  pruned = true;
  assert.equal((await notes.refresh()).height, 1000);
  assert.equal(scan.starts, 1, "missing historical evidence cannot hold the ordinary scan forever");
  const outcomes = await notes.check(1000);
  assert.equal(outcomes[0]?.send.digest, B);
  assert.equal(outcomes[0]?.outcome, "final");
  assert.deepEqual(notes.onTheWay().map((pending) => [pending.digest, pending.frameHex, pending.sources]), [[A, "f077", [3, 9]]]);
  assert.equal(seen.some((request) => request.startsWith("POST ")), false, "no new proof frame or submission is invented");
  await notes.close();
});
