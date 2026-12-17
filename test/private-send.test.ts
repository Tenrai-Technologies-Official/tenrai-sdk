import { testFinality } from "./support/finality.ts";
import { testOutcomes } from "./support/outcomes.ts";
import assert from "node:assert/strict";
import { memorySendsLease } from "./support/private-store.ts";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { PrivateNotes, type PrivateNotesStore } from "../src/wallet/private-notes.ts";
import { ProofFailure, browserProver, proofEstimate, proverThreads, type PrivateProver, type ProveOptions } from "../src/wallet/prover.ts";
import { PROVER_FILES } from "../src/wallet/prover-pins.ts";
import type { Bindings } from "../src/wallet/runtime.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";

const NODE = "http://127.0.0.1:28701/";
const DIGEST = "ab".repeat(48);
const KEYS = "11".repeat(48);
const SCHEDULE = "22".repeat(48);
const STATUS = {
  active: true,
  protocol: { verifier_keys_digest: KEYS, fits_consensus_limits: true, security_qualification: "incomplete" },
  fees: { schedule_digest: SCHEDULE },
};
const RULES = { verifier_keys_digest: KEYS, schedule_digest: SCHEDULE, fee_atoms: "7", minimum_note_atoms: "5", validity_cuts: 360 };

function conflict(reason: string): Response {
  return json({ api_version: 1, code: "conflict", message: reason, retry_after_millis: null, reason }, 409);
}

function summary(fields: object = {}): string {
  return JSON.stringify({
    kind: "transfer",
    route: "transfers",
    digest: DIGEST,
    amount_atoms: "500",
    fee_atoms: "7",
    change_atoms: "3",
    anchor_height: 40,
    valid_until_height: 400,
    sources: [3, 9],
    inputs: [],
    own_note_commitments: ["33".repeat(48)],
    ...fields,
  });
}

/** Plays the WASM's part for what spending asks of it. */
class FakeScan {
  given: [string, string][] = [];
  freed = 0;
  input = new Uint8Array([1, 2, 3]);
  plan: object = { sources: [3, 9], change_atoms: "3" };
  isRegistered = true;
  frameOf: (proof: Uint8Array) => Uint8Array = (proof) => new Uint8Array([0xf0, ...proof]);
  reads = 0;
  height = 40;
  proofHeight = 0;
  frameKind = "transfer";
  frameInputs: unknown[] = [];
  /** Like the WASM, a refresh under way leaves no verified summary until it ends. */
  halfRead = false;
  #left = 0;

  #finished(): void {
    if (this.#left > 0) throw new Error("the refresh is not finished");
  }
  privateAddress(): string {
    return "dtrai1own";
  }
  damaged(): boolean {
    return false;
  }
  rolledBackFrom(): bigint | undefined {
    return undefined;
  }
  start(): void {
    this.#left = this.reads;
  }
  next(): string {
    return JSON.stringify({ kind: this.#left > 0 ? "anchor" : "done" });
  }
  takeAnchor(): void {
    this.#left -= 1;
  }
  unsavedRows(): bigint {
    return 0n;
  }
  summary(): string {
    if (this.halfRead && this.#left > 0) throw new Error("the private inventory is not verified");
    return JSON.stringify({ height: this.height, balance_atoms: "20",note_count:"2",note_cursor:"10", notes: [{ note: 3, value_atoms: "10" }, { note: 9, value_atoms: "10" }] });
  }
  verifiedHead(): string {
    return JSON.stringify({ network: "development", chain_id: KEYS, protocol_version: 2, params_hash: SCHEDULE,
      finalized: { height: JSON.parse(this.summary()).height, cut_id: KEYS, state_root: SCHEDULE, validator_set_id: KEYS } });
  }
  statementFrameInfo(): string {
    return JSON.stringify({ digest: DIGEST, class: this.frameKind, valid_from_height: 40, valid_until_height: 400, output_commitments: this.frameKind === "exit" ? [] : ["33".repeat(48)], inputs: this.frameInputs });
  }
  statementSourcesUnspent(_frame: string, sources: string): boolean {
    const read = JSON.parse(this.summary()) as { height: number; notes: { note: number }[] };
    return read.height > 400 && (JSON.parse(sources) as number[]).every((source) => read.notes.some((note) => note.note === source));
  }
  statementProofRequest(height: bigint): string { this.proofHeight = Number(height); return JSON.stringify({ kind: "ready" }); }
  takeStatementBridge(): void {}
  verifyStatementExecution(frame: string, digest: string, kind: string): string {
    assert.equal(frame, "f077");
    return JSON.stringify({ digest, class: kind, height: this.proofHeight, cut_id: KEYS });
  }
  seal(): Uint8Array {
    return new Uint8Array([1]);
  }
  mark(): Uint8Array {
    return new Uint8Array([2]);
  }
  recordsFrom(): bigint | undefined {
    return undefined;
  }
  takeRecords(): void {}
  registered(): boolean {
    this.#finished();
    return this.isRegistered;
  }
  sealSends(plaintext: Uint8Array): Uint8Array {
    return new Uint8Array([0xee, ...plaintext]);
  }
  openSends(sealed: Uint8Array): Uint8Array {
    assert.equal(sealed[0], 0xee);
    return sealed.slice(1);
  }
  beginRecords(_addresses: string): void { /* Transport fixture; the native checker verifies selected owners. */ }

  registration(): Uint8Array {
    return new Uint8Array([0xaa]);
  }
  planned: string[] = [];
  planTransfer(_amount: string, reserved: string): string {
    this.planned.push(reserved);
    return JSON.stringify(this.plan);
  }
  #query:object={};
  inventoryRoots():string{return JSON.stringify({roots:[],sealed_byte_budget:"999999999"});}
  inventoryNext():string{return JSON.stringify({kind:"done"});}
  inventoryResult():string{return JSON.stringify(this.#query);}
  beginSelection(amount:string,reserved:string):void{this.#query=JSON.parse(this.planTransfer(amount,reserved));}
  beginSources():void{this.#query={kind:"sources_ready"};}
  beginNotePage(after:string|undefined,limit:number):void{
    const notes=JSON.parse(this.summary()).notes.filter((row:{note:number})=>after===undefined||BigInt(row.note)>BigInt(after))
      .slice(0,limit).map((row:{note:number;value_atoms:string;note_commitment?:string})=>({...row,note_commitment:row.note_commitment??(row.note===3?"33":"99").repeat(48)}));
    this.#query={notes,next_note:null};
  }
  startHeadOnly():void{this.#left=0;}
  registrationVerifiedHead():string{return this.verifiedHead();}
  scratchGeneration():undefined{return undefined;}
  #prepared(kind: string, request: string, fields: object) {
    const statement = JSON.parse(summary(fields)) as { kind: string; inputs: unknown[] };
    this.frameKind = statement.kind;
    this.frameInputs = statement.inputs;
    this.given.push([kind, request]);
    return {
      summary: () => summary(fields),
      proverInput: () => this.input,
      frame: (proof: Uint8Array) => this.frameOf(proof),
      free: () => {
        this.freed += 1;
      },
    };
  }
  prepareTransfer(request: string) {
    this.#finished();
    return this.#prepared("transfer", request, {});
  }
  prepareExit(request: string) {
    return this.#prepared("exit", request, { kind: "exit", route: "exits", sources: JSON.parse(request).notes, own_note_commitments: [] });
  }
  prepareEnter(_root: unknown, _manifest: string, request: string) {
    const coins = JSON.parse(request).coins as { transaction_id: string; output_index: string }[];
    return this.#prepared("enter", request, {
      kind: "enter",
      route: "enters",
      sources: [],
      inputs: coins.map((coin) => ({ transaction_id: coin.transaction_id, output_index: Number(coin.output_index) })),
    });
  }
  free(): void {}
}

function store(): PrivateNotesStore & { values: Map<string, Uint8Array> } {
  const values = new Map<string, Uint8Array>();
  return {
    values,
    id:"memory-private-account",outcomes:testOutcomes(),
    acquireSendsLease: memorySendsLease(),
    async read(name) {
      return values.get(name) ?? null;
    },
    async write(name, bytes) {
      values.set(name, bytes);
    },
  };
}

const proving: PrivateProver = {
  async prove(input) {
    input.fill(0);
    return new Uint8Array([0x77]);
  },
};

async function opened(routes: Parameters<typeof routedFetch>[0], options: { network?: "mainnet" | "development"; coins?: unknown[]; rules?: object; plan?: (amount: string, itself: boolean, amounts: string) => string; coin?: (key: string) => Promise<unknown> } = {}) {
  const scan = new FakeScan();
  const { fetch, seen } = routedFetch({
    "GET /v1/private/status": () => json(STATUS),
    "GET /v1/private/anchor": () => json({}),
    "POST /v1/private/transfers": () => json({ api_version: 1, id: DIGEST }),
    "POST /v1/private/exits": () => json({ api_version: 1, id: DIGEST }),
    "POST /v1/private/enters": () => json({ api_version: 1, id: DIGEST }),
    "GET /v1/transactions/manifest": () => json({ network: "development" }),
    ...Object.fromEntries([70, 77, 399].flatMap((height) => [
      [`GET /v1/finality/cuts/${height}`, () => json({})],
      [`GET /v1/cuts/${height}`, () => json({})],
      [`GET /v1/private/cuts/${height}`, () => json({})],
    ])),
    ...routes,
  });
  const client = new TenraiClient({ url: NODE, fetch, retries: 0 });
  const wasm = {
    PrivateScan: function () {
      return scan;
    },
    privateRules: () => JSON.stringify(options.rules ?? RULES),
    planPrivateEnter: options.plan ?? ((_amount: string, _itself: boolean, amounts: string) =>
      JSON.stringify(JSON.parse(amounts).length ? { inputs: [0], rest_atoms: "0", notes: ["500"] } : { problem: "not_enough" })),
  } as unknown as Bindings;
  const memory = store();
  const root = testFinality({}) as { finalityHeight: () => bigint };
  const notes = await PrivateNotes.open(wasm, root as never, options.network ?? "development", 0, client, { store: memory }, async () => (options.coins ?? []) as never,
    undefined, undefined, (options.coin ?? (async () => null)) as never);
  return { notes, scan, seen, memory, client, root };
}

const send = { prover: proving };

test("a transfer proves on this device, sends the checked frame and holds its notes until it is final", async () => {
  let known: unknown = null;
  let posted: unknown = null;
  const { notes, scan, memory } = await opened({
    [`GET /v1/private/statements/${DIGEST}`]: () => (known ? json(known) : apiError(404, "not_found", "unknown")),
    "POST /v1/private/transfers": ({ body }) => {
      posted = body;
      return json({ api_version: 1, id: DIGEST });
    },
  });
  const entry = await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  assert.equal(entry.stage, "pool");
  assert.deepEqual(entry.sources, [3, 9]);
  assert.equal(entry.frameHex, "f077");
  assert.equal(scan.freed, 1);
  assert.deepEqual([...scan.input], [0, 0, 0]);
  assert.deepEqual(posted, { bytes: "f077" });
  assert.equal(notes.onTheWay().length, 1);
  assert.equal(memory.values.get("sends")?.[0], 0xee, "amounts and recipients stay sealed");

  known = { height: 77 };
  scan.height = 100;
  const outcomes = await notes.check(100);
  assert.equal(outcomes[0]?.outcome, "final");
  assert.equal(notes.onTheWay().length, 0);
});

test("a proof that is stopped or a frame that fails its check leaves nothing behind", async () => {
  const { notes, scan, seen, memory } = await opened({});
  const stopped: PrivateProver = {
    async prove() {
      throw new ProofFailure("cancelled", "the proof was cancelled");
    },
  };
  await assert.rejects(notes.transfer({ to: "dtrai1other", amount: 500n }, { prover: stopped }), ProofFailure);
  assert.equal(notes.onTheWay().length, 0);
  assert.equal(new TextDecoder().decode(memory.values.get("sends")?.slice(1)).includes(DIGEST), false);

  scan.frameOf = () => {
    throw new Error("the proof does not verify");
  };
  await assert.rejects(notes.transfer({ to: "dtrai1other", amount: 500n }, send), /does not verify/);
  assert.equal(notes.onTheWay().length, 0);
  assert.equal(scan.freed, 2);
  assert.equal(seen.includes("POST /v1/private/transfers"), false);
});

test("a refusal retains the original frame for review and explicit retry", async () => {
  let posts = 0;
  const { notes } = await opened({
    "POST /v1/private/transfers": () => {
      posts += 1;
      if (posts === 1) return conflict("note_pooled");
      throw new Error("the line is gone");
    },
    [`GET /v1/private/statements/${DIGEST}`]: () => apiError(404, "not_found", "unknown"),
  });
  await assert.rejects(notes.transfer({ to: "dtrai1other", amount: 500n }, send), /note_pooled/);
  assert.equal(notes.onTheWay()[0]?.stage, "needs_review");
  assert.deepEqual(notes.onTheWay()[0]?.sources, [3, 9]);
  await notes.check(100);
  assert.equal(posts, 1, "a reviewed request is not retried automatically");
  const kept = await notes.retry(DIGEST);
  assert.equal(kept.frameHex, "f077");
  assert.equal(kept.digest, DIGEST);
  assert.equal(posts, 2);
});

test("a check while the statement is on the line sends no second copy", async () => {
  let posts = 0;
  let answer: (response: Response) => void = () => {};
  const { notes } = await opened({
    "POST /v1/private/transfers": () => {
      posts += 1;
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    },
    [`GET /v1/private/statements/${DIGEST}`]: () => apiError(404, "not_found", "unknown"),
  });
  const sending = notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  while (posts === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await notes.check(100);
  assert.equal(posts, 1);
  answer(json({ api_version: 1, id: DIGEST }));
  assert.equal((await sending).stage, "pool");
});

test("a refresh, a recipient check and a send take turns on the one scan", async () => {
  const { notes, scan, seen } = await opened({
    "GET /v1/private/anchor": async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return json({});
    },
  });
  scan.reads = 2;
  const [read, known, sent] = await Promise.all([
    notes.refresh(),
    notes.registered("dtrai1other"),
    notes.transfer({ to: "dtrai1other", amount: 500n }, send),
    notes.refresh(),
  ]);
  assert.equal(read.height, 40);
  assert.equal(known, true);
  assert.equal(sent.stage, "pool");
  assert.equal(seen.filter((route) => route === "GET /v1/private/anchor").length, 6);
});

test("a send whose proof ends while a refresh reads the scan waits for the refresh, then goes out", async () => {
  const { notes, scan } = await opened({
    "GET /v1/private/anchor": async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return json({});
    },
  });
  scan.halfRead = true;
  let proven: ((proof: Uint8Array) => void) | undefined;
  const prover: PrivateProver = { prove: (input) => { input.fill(0); return new Promise((resolve) => { proven = resolve; }); } };
  const sending = notes.transfer({ to: "dtrai1other", amount: 500n }, { prover });
  while (!proven) await new Promise((resolve) => setTimeout(resolve, 1));
  scan.reads = 1;
  const reading = notes.refresh();
  await new Promise((resolve) => setTimeout(resolve, 5));
  proven(new Uint8Array([0x77]));
  assert.equal((await sending).stage, "pool");
  assert.equal((await reading).height, 40);
});

test("a refresh that fails leaves the next one its turn", async () => {
  let reads = 0;
  const { notes, scan } = await opened({
    "GET /v1/private/anchor": () => {
      reads += 1;
      return reads === 1 ? apiError(400, "invalid_request", "no") : json({});
    },
  });
  scan.reads = 1;
  const [first, second] = await Promise.allSettled([notes.refresh(), notes.refresh()]);
  assert.equal(first.status, "rejected");
  assert.equal(second.status, "fulfilled");
});

test("what a running proof spends is held, and comes free when the proof ends", async () => {
  let stop: (failure: Error) => void = () => {};
  const held: PrivateProver = {
    prove: () =>
      new Promise((_resolve, reject) => {
        stop = reject;
      }),
  };
  const coin = { transactionId: "cd".repeat(48), outputIndex: 1, amount: 700n, branch: "receive", index: 0 };
  const { notes, scan } = await opened({}, { coins: [coin] });
  const key = `${coin.transactionId}:${coin.outputIndex}`;

  const running = notes.transfer({ to: "dtrai1other", amount: 500n }, { prover: held });
  while (!scan.given.length) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  scan.plan = { problem: "too_few_notes" };
  await assert.rejects(notes.transfer({ to: "dtrai1other", amount: 5n }, send), /fewer free/);
  assert.deepEqual(JSON.parse(scan.planned.at(-1) ?? ""), [3, 9]);
  await assert.rejects(notes.exit({ to: "dtrai1other", notes: [3] }, send), /on its way/);
  scan.plan = { sources: [3, 9], change_atoms: "3" };
  stop(new Error("the proof failed"));
  await assert.rejects(running, /the proof failed/);
  assert.equal(notes.onTheWay().length, 0);
  await notes.exit({ to: "dtrai1other", notes: [3] }, send);

  const other = await opened({}, { coins: [coin] });
  const entering = other.notes.enter({ amount: 500n }, { prover: held });
  while (!other.scan.given.length) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(other.notes.holdsCoin(key), true, "an ordinary send cannot take the coin of a running proof");
  await assert.rejects(other.notes.enter({ amount: 500n }, send), /do not cover/);
  stop(new Error("the proof failed"));
  await assert.rejects(entering, /the proof failed/);
  assert.equal(other.notes.holdsCoin(key), false);
});

test("two checks at the same time tell an outcome once", async () => {
  const { notes, scan } = await opened({
    "POST /v1/private/transfers": () => {
      throw new Error("the line is gone");
    },
    [`GET /v1/private/statements/${DIGEST}`]: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return json({ api_version: 1, digest: DIGEST, height: 70 });
    },
  });
  await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  scan.height = 100;
  const [first, second] = await Promise.all([notes.check(100), notes.check(100)]);
  assert.equal(first.length + second.length, 1);
  assert.equal(notes.recent().length, 1);
});

test("a node that holds the statement already counts as taken", async () => {
  const { notes } = await opened({
    "POST /v1/private/transfers": () => conflict("already_pooled"),
  });
  assert.equal((await notes.transfer({ to: "dtrai1other", amount: 500n }, send)).stage, "pool");
});

test("a statement past its verified last cut releases only unused notes", async () => {
  let posts = 0;
  const { notes, scan } = await opened({
    "POST /v1/private/transfers": () => {
      posts += 1;
      if (posts === 1) throw new Error("the line is gone");
      return json({ api_version: 1, id: DIGEST });
    },
    [`GET /v1/private/statements/${DIGEST}`]: () => apiError(404, "not_found", "unknown"),
  });
  await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  assert.deepEqual(await notes.check(100), []);
  assert.equal(notes.onTheWay()[0]?.stage, "pool");
  assert.deepEqual(await notes.check(401), [], "a caller-supplied height cannot expire a payment");
  assert.equal(notes.onTheWay().length, 1);
  scan.height = 401;
  const outcomes = await notes.check(401);
  assert.equal(outcomes[0]?.outcome, "expired");
  assert.equal(notes.onTheWay().length, 0);
});

test("a new note is a payment unless a transaction of this wallet leaves it", async () => {
  const { notes, scan } = await opened({});
  const summaries = (held: { note: number; value_atoms: string; note_commitment?: string }[]) =>
    JSON.stringify({ height: 40, balance_atoms: String(held.reduce((sum, row) => sum + BigInt(row.value_atoms), 0n)), note_count: String(held.length),
      note_cursor: String(Math.max(...held.map((row) => row.note)) + 1), notes: held });
  const source = { note: 3, value_atoms: "10", note_commitment: "11".repeat(48) };
  const change = { note: 4, value_atoms: "3", note_commitment: "33".repeat(48) };
  scan.summary = () => summaries([source]);
  assert.deepEqual((await notes.refresh()).received, [], "what the first read finds is no news");
  await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  scan.summary = () => summaries([source, change]);
  assert.deepEqual((await notes.refresh()).received, [], "the change carries this wallet's own output commitment");
  scan.summary = () => summaries([source, change, { note: 9, value_atoms: "77" }]);
  const { received } = await notes.refresh();
  assert.equal(received.length, 1);
  assert.equal(received[0]?.amountAtoms, "77");
  assert.equal(notes.recent()[0]?.kind, "received");
});

test("the statements on their way survive a restart and keep what they hold", async () => {
  const { notes, memory, client } = await opened({});
  await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  await notes.close();
  const wasm = { PrivateScan: function () { return new FakeScan(); } } as unknown as Bindings;
  const again = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store: memory });
  assert.deepEqual(again.onTheWay()[0]?.sources, [3, 9]);
});

test("the notes a statement on its way spends are not offered again", async () => {
  const { notes, scan } = await opened({});
  await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  await notes.transfer({ to: "dtrai1other", amount: 500n }, send);
  assert.deepEqual(JSON.parse(scan.given[1]?.[1] ?? "").reserved, [3, 9]);
  await assert.rejects(notes.exit({ to: "dtrai1other", notes: [3] }, send), /on its way/);
});

test("an ENTER names its coins with their paths and holds them", async () => {
  const coins = [
    { transactionId: "cd".repeat(48), outputIndex: 1, amount: 900n, branch: "receive", index: 4 },
    { transactionId: "ef".repeat(48), outputIndex: 0, amount: 100n, branch: "change", index: 2 },
  ];
  const { notes, scan, memory, client } = await opened({}, { coins });
  const entry = await notes.enter({ amount: 500n }, send);
  const request = JSON.parse(scan.given[0]?.[1] ?? "");
  assert.deepEqual(request.coins[0], {
    transaction_id: "cd".repeat(48), output_index: "1", amount: "900", account: "0", branch: "receive", index: "4",
  });
  assert.equal(request.to, undefined);
  assert.deepEqual(entry.inputs, [`${"cd".repeat(48)}:1`]);
  assert.equal(notes.holdsCoin(`${"cd".repeat(48)}:1`), true);
  assert.equal(notes.holdsCoin(`${"ef".repeat(48)}:0`), false);
  await notes.close();
  assert.equal(notes.holdsCoin(`${"cd".repeat(48)}:1`), true, "closing the scan cannot revoke an executable ENTER");
  assert.equal(notes.holdsCoin(`${"ef".repeat(48)}:0`), false);
  const reopened = Object.assign(new FakeScan(), { frameKind: scan.frameKind, frameInputs: scan.frameInputs });
  const wasm = { PrivateScan: function () { return reopened; } } as unknown as Bindings;
  const again = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store: memory });
  assert.equal(again.holdsCoin(`${"cd".repeat(48)}:1`), true, "a reopened journal still holds it");
  await again.close();
});

test("nothing is proven against a node with other rules, or on mainnet while the review is open", async () => {
  const other = await opened({}, { rules: { ...RULES, verifier_keys_digest: "33".repeat(48) } });
  await assert.rejects(other.notes.transfer({ to: "dtrai1other", amount: 500n }, send), /other private rules/);
  const main = await opened({}, { network: "mainnet" });
  await assert.rejects(main.notes.transfer({ to: "trai1other", amount: 500n }, send), /stay off on mainnet/);
});

test("an unregistered wallet or recipient is told before any proof", async () => {
  const { notes, scan } = await opened({});
  scan.isRegistered = false;
  await assert.rejects(notes.transfer({ to: "dtrai1other", amount: 500n }, send), /not published/);
  assert.equal(scan.given.length, 0);
});

test("an unreviewed registration cannot publish", async () => {
  let posts = 0;
  const { notes } = await opened({ "POST /v1/private/registrations": () => { posts += 1; return conflict("already_registered"); } });
  await assert.rejects(notes.register({} as Parameters<typeof notes.register>[0]), /review a registration quote/);
  assert.equal(posts, 0);
});
test("threads leave a core free, stop at eight, and need the page's headers", () => {
  const scope = (cores: number, isolated = true) => ({ crossOriginIsolated: isolated, navigator: { hardwareConcurrency: cores } });
  assert.equal(proverThreads(scope(12)), 8);
  assert.equal(proverThreads(scope(4)), 3);
  assert.equal(proverThreads(scope(12, false)), 0);
});

test("the prover pins name every file of the package and its release", async () => {
  const { readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const release = JSON.parse(await readFile(new URL("../prover/release.json", import.meta.url), "utf8").then((text) => text.replace(/^﻿/, ""))) as { files: Record<string, string> };
  assert.deepEqual(PROVER_FILES, release.files);
  for (const [file, digest] of Object.entries(release.files)) {
    const bytes = await readFile(new URL(`../prover/${file}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, file);
  }
});

test("a browser prover refuses scripts that are not the reviewed ones and wipes the input", async () => {
  const input = new Uint8Array([5, 5]);
  const fetcher = globalThis.fetch;
  globalThis.fetch = (async () => new Response("changed")) as typeof fetch;
  try {
    await assert.rejects(browserProver({ folder: "http://127.0.0.1:1/prover/", createWorker: () => { throw new Error("must not start"); } }).prove(input), (error: ProofFailure) => error.kind === "unavailable");
  } finally {
    globalThis.fetch = fetcher;
  }
  assert.deepEqual([...input], [0, 0]);
});

test("a proof's time goes by the threads it gets, and once there was one, by the last proof here", () => {
  assert.deepEqual(proofEstimate("large", { threads: 8 }), { from: 30, to: 60, expected: 45, measured: false });
  assert.deepEqual(proofEstimate("exit", { threads: 0 }), { from: 60, to: 180, expected: 120, measured: false });
  assert.deepEqual(proofEstimate("large", { native: true }), { from: 10, to: 30, expected: 20, measured: false });
  assert.deepEqual(proofEstimate("large", { threads: 8, lastSeconds: 40 }), { from: 32, to: 50, expected: 40, measured: true });
  for (const lastSeconds of [Number.NaN, 0, -3, Infinity]) assert.equal(proofEstimate("exit", { threads: 3, lastSeconds }).measured, false);
});

test("the prover hears which stages its proof goes by", async () => {
  const heard: (ProveOptions | undefined)[] = [];
  const recording: PrivateProver = {
    async prove(input, options) {
      heard.push(options);
      input.fill(0);
      return new Uint8Array([0x77]);
    },
  };
  const coins = [{ transactionId: "cd".repeat(48), outputIndex: 1, amount: 900n, branch: "receive", index: 4 }];
  const { notes } = await opened({}, { coins });
  await notes.enter({ amount: 500n }, { prover: recording });
  assert.equal(heard[0]?.kind, "large");
});

test("money is prepared only from a scan at the newest head the wallet verified, though cuts finalize meanwhile", async () => {
  const { notes, scan, root } = await opened({});
  let chain = 40n;
  let highest = 40n;
  root.finalityHeight = () => highest;
  scan.startHeadOnly = () => { chain += 1n; highest = chain; };
  const start = scan.start.bind(scan);
  scan.start = () => { start(); chain += 1n; highest = chain; scan.height = Number(chain); };
  const prepare = scan.prepareExit.bind(scan);
  scan.prepareExit = (request: string) => {
    if (BigInt(scan.height) < highest) throw new Error("refresh this money context to the already verified wallet head");
    return prepare(request);
  };
  const exit = await notes.exit({ to: "dtrai1other", notes: [3] }, send);
  assert.equal(exit.stage, "pool");
  assert.equal(BigInt(scan.height), highest);
});

/** The rule every wallet follows: the largest coins first, until they hold the amount and the fee. */
function largestFirst(amount: string, _itself: boolean, amounts: string): string {
  const values = (JSON.parse(amounts) as string[]).map((value, index) => [BigInt(value), index] as const)
    .sort((a, b) => (a[0] > b[0] ? -1 : a[0] < b[0] ? 1 : 0));
  const needed = BigInt(amount) + 7n;
  let total = 0n;
  const inputs: number[] = [];
  for (const [value, index] of values) {
    total += value;
    inputs.push(index);
    if (total >= needed) return JSON.stringify({ inputs, rest_atoms: (total - needed).toString() });
  }
  return JSON.stringify({ problem: "not_enough" });
}

test("an ENTER takes the smallest coin that covers it, so larger coins stay public", async () => {
  const coins = [
    { transactionId: "cd".repeat(48), outputIndex: 1, amount: 67_938_999_750_904n, branch: "receive", index: 4 },
    { transactionId: "ef".repeat(48), outputIndex: 0, amount: 520n, branch: "change", index: 2 },
    { transactionId: "ab".repeat(48), outputIndex: 2, amount: 100n, branch: "change", index: 3 },
  ];
  const { notes, scan } = await opened({}, { coins, plan: largestFirst });
  assert.deepEqual(await notes.planEnter({ amount: 500n }), { spentAtoms: 520n, restAtoms: 13n, feeAtoms: 7n });
  await notes.enter({ amount: 500n, restAtoms: 13n }, send);
  const request = JSON.parse(scan.given[0]?.[1] ?? "");
  assert.deepEqual(request.coins.map((coin: { transaction_id: string }) => coin.transaction_id), ["ef".repeat(48)]);
});

test("an ENTER that only a large coin covers shows its private rest and refuses a changed one", async () => {
  const coins = [
    { transactionId: "cd".repeat(48), outputIndex: 1, amount: 67_938_999_750_904n, branch: "receive", index: 4 },
    { transactionId: "ab".repeat(48), outputIndex: 2, amount: 100n, branch: "change", index: 3 },
  ];
  const { notes, scan } = await opened({}, { coins, plan: largestFirst });
  const plan = await notes.planEnter({ amount: 1_000_000_000n });
  assert.equal(plan.spentAtoms, 67_938_999_750_904n);
  assert.equal(plan.restAtoms, 67_938_999_750_904n - 1_000_000_000n - 7n, "the review names what becomes private beyond the amount");
  await assert.rejects(notes.enter({ amount: 1_000_000_000n, restAtoms: 0n }, send), /coins changed since the review/);
  assert.equal(scan.given.length, 0, "nothing is prepared when the rest is not the reviewed one");
});

const SPLIT_TX = "5a".repeat(48);
const SPLIT_OUTPUT = `${SPLIT_TX}:0`;

function splitConversion() {
  return {
    id: "a".repeat(32), direction: "enter" as const, amountAtoms: "500", to: null, created: 1, paused: false,
    steps: [
      { kind: "split" as const, state: "signed" as const, valueAtoms: "507", feeAtoms: "4", transactionId: SPLIT_TX, outputIndex: 0, address: "dtrai1self", validUntil: 900 },
      { kind: "enter" as const, state: "ready" as const, amountAtoms: "500", feeAtoms: "7", to: null, coins: [], digest: null, attempts: 0 },
    ],
  };
}

test("an exact conversion splits off a coin, enters exactly that coin and ends when a final cut ran it", async () => {
  const found = new Map<string, unknown>();
  let known: unknown = null;
  const coins = [{ transactionId: "cd".repeat(48), outputIndex: 1, amount: 67_938_999_750_904n, branch: "receive", index: 4 }];
  const { notes, scan } = await opened({
    [`GET /v1/private/statements/${DIGEST}`]: () => (known ? json(known) : apiError(404, "not_found", "unknown")),
  }, { coins, plan: largestFirst, coin: async (key) => found.get(key) ?? null });
  assert.deepEqual(await notes.planExactEnter({ amount: 500n }), { split: 507n });
  const pending = new Set<string>();
  let sent = 0;
  await notes.beginConversion(splitConversion(), async () => { sent += 1; pending.add(SPLIT_TX); }, (id) => pending.has(id));
  assert.equal(sent, 1);
  assert.equal(notes.conversion?.steps[0]?.state, "sent");
  assert.equal(notes.holdsCoin(SPLIT_OUTPUT), true, "the split output is kept from every other spend");
  const side = { tip: () => 100, transactionPending: (id: string) => pending.has(id) };
  assert.equal((await notes.advanceConversion(side, send)).waiting, "final_cut");
  assert.equal(scan.given.length, 0, "no ENTER before the split is final");

  found.set(SPLIT_OUTPUT, { transactionId: SPLIT_TX, outputIndex: 0, amount: 507n, branch: "receive", index: 0 });
  pending.delete(SPLIT_TX);
  assert.equal((await notes.advanceConversion(side, send)).waiting, "final_cut");
  const request = JSON.parse(scan.given.at(-1)?.[1] ?? "");
  assert.equal(request.amount, "500");
  assert.deepEqual(request.coins.map((coin: { transaction_id: string; output_index: string }) => [coin.transaction_id, coin.output_index]), [[SPLIT_TX, "0"]]);
  assert.equal(notes.onTheWay().length, 1);
  assert.equal(notes.conversion?.steps[1]?.state, "sent");
  assert.equal(notes.holdsCoin(SPLIT_OUTPUT), true, "the ENTER statement holds the coin from here");

  known = { height: 77 };
  scan.height = 100;
  await notes.check(100);
  const result = await notes.advanceConversion(side, send);
  assert.equal(result.done?.outcome, "done");
  assert.equal(notes.conversion, null);
});

test("an exact ENTER spends exactly the named coins and nothing that does not hold the amount and the fee", async () => {
  const exact = { transactionId: "ab".repeat(48), outputIndex: 3, amount: 507n, branch: "change", index: 1 };
  const short = { ...exact, outputIndex: 4, amount: 506n };
  const lookup = new Map<string, unknown>([[`${"ab".repeat(48)}:3`, exact], [`${"ab".repeat(48)}:4`, short]]);
  const { notes, scan } = await opened({}, { coins: [], coin: async (key) => lookup.get(key) ?? null });
  await assert.rejects(notes.enter({ amount: 500n, coins: [`${"ab".repeat(48)}:4`] }, send), /exactly the amount and the fee/);
  await assert.rejects(notes.enter({ amount: 500n, coins: [`${"ab".repeat(48)}:9`] }, send), /no longer available/);
  assert.equal(scan.given.length, 0);
  await notes.enter({ amount: 500n, coins: [`${"ab".repeat(48)}:3`] }, send);
  const request = JSON.parse(scan.given[0]?.[1] ?? "");
  assert.deepEqual(request.coins.map((coin: { output_index: string }) => coin.output_index), ["3"]);
  await assert.rejects(notes.enter({ amount: 500n, coins: [`${"ab".repeat(48)}:3`] }, send), /spends this coin already/);
});

test("a split that never reached the wallet stops the conversion; one the wallet kept despite a lost answer goes on", async () => {
  const first = await opened({});
  await assert.rejects(first.notes.beginConversion(splitConversion(), async () => { throw new Error("the line dropped"); }, () => false), /line dropped/);
  assert.equal(first.notes.conversion, null);
  assert.equal(first.notes.conversionHistory[0]?.reason, "split_not_sent");
  assert.equal(first.notes.holdsCoin(SPLIT_OUTPUT), false);

  const second = await opened({});
  await second.notes.beginConversion(splitConversion(), async () => { throw new Error("no answer"); }, () => true);
  assert.equal(second.notes.conversion?.steps[0]?.state, "sent");
});

test("a conversion survives closing the private notes and keeps its split output held", async () => {
  const { notes, memory, client } = await opened({});
  await notes.beginConversion(splitConversion(), async () => {}, () => true);
  await notes.close();
  assert.equal(notes.holdsCoin(SPLIT_OUTPUT), true, "closing cannot release a split output a conversion keeps");
  const wasm = { PrivateScan: function () { return new FakeScan(); }, privateRules: () => JSON.stringify(RULES) } as unknown as Bindings;
  const again = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store: memory }, async () => [] as never);
  assert.equal(again.conversion?.steps[0]?.state, "sent");
  assert.equal(again.holdsCoin(SPLIT_OUTPUT), true);
});
