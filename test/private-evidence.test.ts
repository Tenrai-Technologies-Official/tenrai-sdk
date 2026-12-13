import assert from "node:assert/strict";
import { after, test } from "node:test";
import { steppedClock } from "./support/stepped-clock.ts";
import type { TenraiClient } from "../src/client.ts";
import { privateSendEvidence, validateStatementSend, type StatementScan } from "../src/wallet/private-send-evidence.ts";
import type { PrivateSend } from "../src/wallet/private-sends.ts";
import type { Bindings } from "../src/wallet/runtime.ts";

const DIGEST = "ab".repeat(48);
const HASH = "cd".repeat(48);
/** The frame of a second statement, whose digest is HASH. */
const OTHER_FRAME = "f078";
const ENTRY: PrivateSend = { digest: DIGEST, kind: "transfer", route: "transfers", amountAtoms: "1", feeAtoms: "1", validUntil: 400,
  sources: [3, 9], inputs: [], to: null, stage: "pool", time: 1, ownNoteCommitments: [], frameHex: "f077" };

/** A protocol double isolates scheduling/bounds; Core tests verify real certificates and canonical frames. */
class Scan implements StatementScan {
  progress = 0;
  links: unknown = 1;
  needed = 130;
  target = 0;
  attempts: string[] = [];
  badBridge = false;
  summary(): string { return JSON.stringify({ height: 1000, notes: [{ note: 3 }, { note: 9 }] }); }
  verifiedHead(): string {
    return JSON.stringify({ network: "development", chain_id: HASH, params_hash: HASH, protocol_version: 2,
      finalized: { height: 1000, cut_id: HASH, state_root: HASH, validator_set_id: HASH } });
  }
  statementFrameInfo(frame: string): string {
    assert.ok(frame === ENTRY.frameHex || frame === OTHER_FRAME);
    return JSON.stringify({ digest: frame === OTHER_FRAME ? HASH : DIGEST, class: "transfer", valid_from_height: 0, valid_until_height: 400, output_commitments:[], inputs: [] });
  }
  statementSourcesUnspent(frame: string, sources: string): boolean {
    assert.equal(frame, ENTRY.frameHex);
    return sources === "[3,9]";
  }
  statementProofRequest(height: bigint): string {
    if (this.target && this.target !== Number(height)) this.progress = 0;
    this.target = Number(height);
    return this.progress >= this.needed ? JSON.stringify({ kind: "ready" }) : JSON.stringify({ kind: "bridge", after: this.progress.toString(16).padStart(516, "0"), max_links: this.links });
  }
  takeStatementBridge(answer: string): void {
    if (this.badBridge || JSON.parse(answer).next !== this.progress + 1) throw new Error("invalid bridge");
    this.progress += 1;
  }
  verifyStatementExecution(frame: string, digest: string, kind: string): string {
    assert.equal(frame, ENTRY.frameHex);
    if (digest !== DIGEST || kind !== "transfer") throw new Error("the original frame has another class or digest");
    return JSON.stringify({ digest, class: kind, height: this.target, cut_id: HASH });
  }
}

const clock = steppedClock();
after(() => clock.restore());

function opened(scan: Scan) {
  let unavailableAfter = Infinity;
  const calls: { name: string; maximum: number; links?: number }[] = [];
  const client = {
    privateTransfers: {
      finalityBridge: async (_after: string, options: { signal: AbortSignal; maxLinks: number; maxResponseBytes: number }) => {
        calls.push({ name: "bridge", maximum: options.maxResponseBytes, links: options.maxLinks });
        clock.tick();
        if (scan.progress >= unavailableAfter) throw new Error("404 history not served");
        return { next: scan.progress + 1 };
      },
      finalizedCutProof: async (_height: number, options: { maxResponseBytes: number }) => { calls.push({ name: "proof", maximum: options.maxResponseBytes }); return {}; },
      cutItems: async (_height: number, options: { maxResponseBytes: number }) => { calls.push({ name: "items", maximum: options.maxResponseBytes }); return {}; },
    },
    cuts: { get: async (_height: number, options: { maxResponseBytes: number }) => { calls.push({ name: "cut", maximum: options.maxResponseBytes }); return {}; } },
  } as unknown as TenraiClient;
  return { evidence: privateSendEvidence(scan, client, {} as Bindings,undefined,async(entry)=>scan.statementSourcesUnspent(entry.frameHex,JSON.stringify(entry.sources)),async work=>work(0n)), calls,
    unavailable: (after: number) => { unavailableAfter = after; } };
}

test("old receipts make bounded progress across calls without resetting the exact target", async () => {
  const scan = new Scan();
  const { evidence, calls } = opened(scan);
  const signal = new AbortController().signal;
  await assert.rejects(evidence.execution(ENTRY, 77, signal), /next check/);
  assert.equal(scan.progress, 64);
  assert.deepEqual(evidence.pending(), { digest: DIGEST, height: 77 });
  await assert.rejects(evidence.execution({ ...ENTRY, digest: HASH, frameHex: OTHER_FRAME }, 78, signal), /another statement/);
  assert.equal(scan.progress, 64);
  await assert.rejects(evidence.execution(ENTRY, 77, signal), /next check/);
  assert.equal(scan.progress, 128);
  assert.equal((await evidence.execution(ENTRY, 77, signal)).digest, DIGEST);
  assert.equal(scan.progress, 130);
  assert.equal(evidence.pending(), undefined);
  assert.ok(calls.filter((call) => call.name === "bridge").every((call) => call.links === 1 && call.maximum === 6 * 1024 * 1024 + 64 * 1024));
  assert.deepEqual(calls.slice(-3).map((call) => [call.name, call.maximum]), [["proof", 6 * 1024 * 1024 + 64 * 1024], ["cut", 1024 * 1024], ["items", 256 * 1024]]);
});

test("pruned or invalid history clears the refresh fence while the caller retains the original pending payment", async () => {
  for (const invalid of [false, true]) {
    const scan = new Scan();
    const { evidence, unavailable } = opened(scan);
    const signal = new AbortController().signal;
    await assert.rejects(evidence.execution(ENTRY, 77, signal), /next check/);
    if (invalid) scan.badBridge = true;
    else unavailable(64);
    await assert.rejects(evidence.execution(ENTRY, 77, signal), invalid ? /invalid bridge/ : /404/);
    assert.equal(evidence.pending(), undefined, "a permanent response cannot starve the next ordinary refresh");
    assert.equal(ENTRY.frameHex, "f077");
    assert.deepEqual(ENTRY.sources, [3, 9]);
    scan.progress = 0;
    scan.needed = 0;
    scan.badBridge = false;
    assert.equal((await evidence.execution(ENTRY, 78, signal)).height, 78, "other receipts can proceed after refreshed history");
  }
});

test("coherent remote/stored class relabelling cannot change the locally retained original frame", async () => {
  const scan = new Scan();
  const { evidence } = opened(scan);
  scan.needed = 0;
  const relabelled: PrivateSend = { ...ENTRY, kind: "exit", route: "exits" };
  assert.throws(() => validateStatementSend(scan, relabelled), /original statement frame/);
  await assert.rejects(evidence.execution(relabelled, 77, new AbortController().signal), /original statement frame/);
  assert.equal(await evidence.sourcesUnspent({ ...ENTRY, sources: [8, 9] }), false, "expiry delegates framed nullifier ownership to WASM");
});


test("an impossible receipt height is rejected before any historical context or bridge work", async () => {
  const scan = new Scan();
  const { evidence, calls } = opened(scan);
  scan.statementFrameInfo = () => JSON.stringify({ digest: DIGEST, class: "transfer", valid_from_height: 50, valid_until_height: 400, output_commitments:[], inputs: [] });
  for (const at of [49, 401]) {
    await assert.rejects(evidence.execution(ENTRY, at, new AbortController().signal), /outside its original frame validity/);
    assert.equal(evidence.pending(), undefined);
    assert.equal(scan.target, 0);
    assert.equal(scan.progress, 0);
    assert.deepEqual(calls, []);
  }
});

test("bridges are asked for with the length the verifier asks, and a length outside 1 to 64 is refused", async () => {
  const scan = new Scan();
  scan.links = 64;
  const { evidence, calls } = opened(scan);
  const signal = new AbortController().signal;
  await assert.rejects(evidence.execution(ENTRY, 77, signal), /next check/);
  assert.ok(calls.filter((call) => call.name === "bridge").every((call) => call.links === 64));
  for (const invalid of [0, 65, 2.5, "64"]) {
    const other = new Scan();
    other.links = invalid;
    const { evidence: refused } = opened(other);
    await assert.rejects(refused.execution(ENTRY, 77, signal), /bounded progress/);
    assert.equal(other.progress, 0);
  }
});
