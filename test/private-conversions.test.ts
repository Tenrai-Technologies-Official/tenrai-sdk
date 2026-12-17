import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONVERSION_RETRY_MILLIS, MAX_CONVERSION_ATTEMPTS, PrivateConversions, conversionEndable, conversionHeldKeys, conversionHeldNotes,
  currentConversionStep, planExactEnter, planExactExit, type ConversionWorld, type PrivateConversion,
} from "../src/wallet/private-conversions.ts";

// Transparent codec: these tests exercise the steps, not account-key cryptography.
const sealer = { sealSends: (bytes: Uint8Array) => bytes.slice(), openSends: (bytes: Uint8Array) => bytes.slice() };
const hex = (marker: number) => marker.toString(16).padStart(2, "0").repeat(48);
const SPLIT_TX = hex(0x51);
const SPLIT_KEY = `${SPLIT_TX}:0`;
const FEE = 30n;
const A = "a".repeat(32);

class Store {
  records = new Map<string, Uint8Array>();
  failWrites = false;
  async read(name: "conversions") { return this.records.get(name) ?? null; }
  async write(name: "conversions", bytes: Uint8Array) {
    if (this.failWrites) throw new Error("disk full");
    this.records.set(name, bytes.slice());
  }
}

function holdsLog() {
  const held = new Map<string, string[]>();
  return { held, hold: (id: string, keys: string[]) => { if (keys.length) held.set(id, [...keys]); else held.delete(id); } };
}

let digests = 0x60;
function world(overrides: Partial<ConversionWorld> = {}) {
  const state = {
    tip: 100, coins: new Map<string, { amount: bigint }>(), pending: new Set<string>(), known: new Set<string>(),
    statements: new Map<string, "pending" | "final">(), node: new Map<string, "final" | "pooled" | "unknown">(),
    notes: [] as { note: number; valueAtoms: bigint; noteCommitment: string }[], ready: true, proving: false, fee: FEE,
    settled: [] as unknown[], proofs: [] as { kind: string; params: Record<string, unknown> }[], refreshed: 0,
    failProof: null as string | null, preparing: false, cancelProof: false, loseStatement: false, poolOnNode: false, clock: 1_000_000,
  };
  const api: ConversionWorld & { state: typeof state } = {
    state,
    now: () => state.clock,
    tip: () => state.tip,
    coin: async (key) => state.coins.get(key) ?? null,
    transactionPending: (id) => state.pending.has(id),
    transactionKnown: (id) => state.known.has(id),
    statementState: (digest) => state.statements.get(digest) ?? "missing",
    statementStatus: async (digest) => state.node.get(digest) ?? "unknown",
    notes: async () => state.notes.map((note) => ({ ...note })),
    refreshNotes: () => { state.refreshed += 1; },
    ready: () => state.ready,
    proving: () => state.proving,
    feeAtoms: () => state.fee,
    ownPrivateAddress: () => "own-private",
    prove: async (kind, params, onProven) => {
      state.proofs.push({ kind, params: { ...params, amountAtoms: params.amountAtoms.toString() } });
      if (state.failProof) {
        const error = new Error(state.failProof) as Error & { conversionPreparing?: boolean };
        if (state.preparing) error.conversionPreparing = true;
        throw error;
      }
      if (state.cancelProof) return false;
      const digest = hex(digests++);
      await onProven({ digest, own_note_commitments: kind === "transfer" ? [hex(0xc1), hex(0xc2)] : [] });
      if (state.poolOnNode) state.node.set(digest, "pooled");
      if (!state.loseStatement) state.statements.set(digest, "pending");
      return true;
    },
    settled: (row) => { state.settled.push(row); },
    ...overrides,
  };
  return api;
}

function enterSplit(amount = 1000n): PrivateConversion {
  return {
    id: A, direction: "enter", amountAtoms: amount.toString(), to: null, created: 1, paused: false,
    steps: [
      { kind: "split", state: "signed", valueAtoms: (amount + FEE).toString(), feeAtoms: "4", transactionId: SPLIT_TX, outputIndex: 0, address: "trai1self", validUntil: 400 },
      { kind: "enter", state: "ready", amountAtoms: amount.toString(), feeAtoms: FEE.toString(), to: null, coins: [], digest: null, attempts: 0 },
    ],
  };
}

function exitSplit(amount = 500n): PrivateConversion {
  return {
    id: "b".repeat(32), direction: "exit", amountAtoms: amount.toString(), to: "trai1payee", created: 1, paused: false,
    steps: [
      { kind: "transfer", state: "ready", amountAtoms: (amount + FEE).toString(), feeAtoms: FEE.toString(), digest: null, commitments: [], note: null, attempts: 0 },
      { kind: "exit", state: "ready", amountAtoms: amount.toString(), feeAtoms: FEE.toString(), to: "trai1payee", notes: [], digest: null, attempts: 0 },
    ],
  };
}

async function open(store = new Store(), log = holdsLog()) {
  const conversions = await PrivateConversions.open(store, sealer, log.hold);
  return { store, log, conversions };
}

async function beginWithSplit(conversions: PrivateConversions, w: ReturnType<typeof world>, conversion = enterSplit()) {
  await conversions.exclusive(async () => {
    await conversions.begin(conversion);
    w.state.pending.add(SPLIT_TX);
    await conversions.editStep(0, (step) => { step.state = "sent"; });
  });
}

test("an exact ENTER splits off the coin, waits for its final cut, then proves exactly that coin", async () => {
  const { conversions, log } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  assert.deepEqual(log.held.get(`conversion-${A}`), [SPLIT_KEY]);
  assert.equal((await conversions.advance(w)).waiting, "final_cut");
  assert.equal(w.state.proofs.length, 0);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  w.state.pending.delete(SPLIT_TX);
  assert.equal((await conversions.advance(w)).waiting, "final_cut");
  assert.deepEqual(w.state.proofs[0], { kind: "enter", params: { amountAtoms: "1000", to: null, coins: [SPLIT_KEY], notes: [] } });
  const sent = conversions.active?.steps[1];
  assert.equal(sent?.state, "sent");
  assert.equal(log.held.has(`conversion-${A}`), false);
  w.state.statements.set((sent as { digest: string }).digest, "final");
  const result = await conversions.advance(w);
  assert.equal(result.done?.outcome, "done");
  assert.equal(conversions.active, null);
});

test("one conversion runs at a time and concurrent advances prove once", async () => {
  const { conversions } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  await assert.rejects(conversions.exclusive(() => conversions.begin({ ...enterSplit(), id: "c".repeat(32) })), /another private conversion/);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  await Promise.all([conversions.advance(w), conversions.advance(w), conversions.advance(w)]);
  assert.equal(w.state.proofs.length, 1);
});

test("a reload before the split reached the wallet stops without moving anything; one after it ran goes on", async () => {
  const store = new Store();
  const first = await open(store);
  await first.conversions.exclusive(() => first.conversions.begin(enterSplit()));
  const copy = new Store();
  copy.records = new Map(store.records);
  const unsent = await open(copy);
  const w = world();
  assert.equal((await unsent.conversions.advance(w)).stopped?.reason, "split_not_sent");
  assert.equal(w.state.proofs.length, 0);
  const ran = await open(store);
  const v = world();
  v.state.known.add(SPLIT_TX);
  assert.equal((await ran.conversions.advance(v)).waiting, "final_cut");
  assert.equal(ran.conversions.active?.steps[0]?.state, "sent");
});

test("a split no final cut ran stops once its validity passed; one that ran but is gone stops as gone", async () => {
  for (const [known, reason] of [[false, "split_expired"], [true, "coin_gone"]] as const) {
    const { conversions } = await open();
    const w = world();
    await beginWithSplit(conversions, w);
    w.state.pending.delete(SPLIT_TX);
    if (known) w.state.known.add(SPLIT_TX);
    w.state.tip = 405;
    assert.equal((await conversions.advance(w)).waiting, "final_cut");
    w.state.tip = 413;
    assert.equal((await conversions.advance(w)).stopped?.reason, reason);
  }
});

test("a proof cut off by a reload is made again from the same coin, never twice sent", async () => {
  const store = new Store();
  const first = await open(store);
  const w = world();
  await beginWithSplit(first.conversions, w);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  await first.conversions.exclusive(async () => {
    await first.conversions.editStep(0, (step) => { step.state = "final"; });
    await first.conversions.editStep(1, (step) => { step.state = "proving"; });
  });
  const again = await open(store);
  await again.conversions.advance(w);
  assert.equal(w.state.proofs.length, 1);
  assert.equal(again.conversions.active?.steps[1]?.state, "sent");
});

test("a statement written down but never sent is proven again; one a node holds is waited for", async () => {
  const { conversions } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  w.state.loseStatement = true;
  w.state.poolOnNode = true;
  assert.equal((await conversions.advance(w)).waiting, "final_cut");
  const first = (conversions.active?.steps[1] as { digest: string }).digest;
  assert.equal((await conversions.advance(w)).waiting, "final_cut");
  assert.equal(w.state.proofs.length, 1);
  w.state.node.set(first, "unknown");
  w.state.loseStatement = false;
  w.state.poolOnNode = false;
  await conversions.advance(w);
  assert.equal(w.state.proofs.length, 2);
  assert.equal((conversions.active?.steps[1] as { attempts: number }).attempts, 1);
});

test("a failed second step tries again after a growing wait and stops after its attempts", async () => {
  const { conversions } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  w.state.failProof = "the proof ran out of memory";
  assert.equal((await conversions.advance(w)).waiting, "retry");
  assert.equal(conversions.lastError, "the proof ran out of memory");
  assert.equal((await conversions.advance(w)).waiting, "retry");
  assert.equal(w.state.proofs.length, 1);
  w.state.clock += CONVERSION_RETRY_MILLIS;
  await conversions.advance(w);
  assert.equal(w.state.proofs.length, 2);
  w.state.clock += CONVERSION_RETRY_MILLIS;
  assert.equal((await conversions.advance(w)).waiting, "retry", "the second wait is longer");
  w.state.clock += CONVERSION_RETRY_MILLIS;
  const result = await conversions.advance(w);
  assert.equal(result.stopped?.reason, "failed");
  assert.equal(result.stopped?.detail, "the proof ran out of memory");
  assert.equal(w.state.proofs.length, MAX_CONVERSION_ATTEMPTS);
});

test("a step that could not be prepared yet waits and tries again without using up an attempt", async () => {
  const { conversions } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  w.state.failProof = "the node did not answer";
  w.state.preparing = true;
  for (let round = 0; round < MAX_CONVERSION_ATTEMPTS + 2; round += 1) {
    assert.equal((await conversions.advance(w)).waiting, "retry");
    w.state.clock += CONVERSION_RETRY_MILLIS;
  }
  assert.equal((conversions.active?.steps[1] as { attempts: number }).attempts, 0);
  w.state.failProof = null;
  await conversions.advance(w);
  assert.equal(conversions.active?.steps[1]?.state, "sent");
});

test("a cancelled proof pauses, keeps the coin held, and continuing tries at once", async () => {
  const { conversions, log } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
  w.state.cancelProof = true;
  assert.equal((await conversions.advance(w)).waiting, "paused");
  assert.deepEqual(log.held.get(`conversion-${A}`), [SPLIT_KEY]);
  assert.equal(conversionEndable(conversions.active), true);
  w.state.cancelProof = false;
  await conversions.exclusive(() => conversions.setPaused(false));
  await conversions.advance(w);
  assert.equal(conversions.active?.steps[1]?.state, "sent");
});

test("a split coin gone or a changed fee or amount stops before any proof", async () => {
  for (const [change, reason] of [["coin", "coin_gone"], ["fee", "amount_changed"], ["amount", "amount_changed"]] as const) {
    const { conversions } = await open();
    const w = world();
    await beginWithSplit(conversions, w);
    w.state.coins.set(SPLIT_KEY, { amount: 1000n + FEE });
    await conversions.exclusive(() => conversions.editStep(0, (step) => { step.state = "final"; }));
    if (change === "coin") w.state.coins.delete(SPLIT_KEY);
    if (change === "fee") w.state.fee = FEE + 1n;
    if (change === "amount") w.state.coins.set(SPLIT_KEY, { amount: 999n + FEE });
    assert.equal((await conversions.advance(w)).stopped?.reason, reason, change);
    assert.equal(w.state.proofs.length, 0, change);
  }
});

test("an exact EXIT splits off a note privately, reads it, then pays exactly that note out", async () => {
  const { conversions } = await open();
  const w = world();
  await conversions.exclusive(() => conversions.begin(exitSplit()));
  await conversions.advance(w);
  assert.deepEqual(w.state.proofs[0], { kind: "transfer", params: { amountAtoms: "530", to: "own-private", coins: [], notes: [] } });
  const transfer = conversions.active?.steps[0] as { digest: string; commitments: string[] };
  assert.deepEqual(transfer.commitments, [hex(0xc1), hex(0xc2)]);
  w.state.statements.set(transfer.digest, "final");
  assert.equal((await conversions.advance(w)).waiting, "scan");
  assert.ok(w.state.refreshed > 0);
  w.state.notes = [{ note: 7, valueAtoms: 530n, noteCommitment: hex(0xc1) }, { note: 8, valueAtoms: 900n, noteCommitment: hex(0xc2) }];
  await conversions.advance(w);
  assert.deepEqual(conversionHeldNotes(conversions.active), []);
  assert.deepEqual(w.state.proofs[1], { kind: "exit", params: { amountAtoms: "500", to: "trai1payee", coins: [], notes: [7] } });
  w.state.statements.set((conversions.active?.steps[1] as { digest: string }).digest, "final");
  assert.equal((await conversions.advance(w)).done?.outcome, "done");
});

test("the split note stays held until its EXIT is on its way, and a gone note stops the EXIT", async () => {
  const scanned: PrivateConversion = {
    ...exitSplit(),
    steps: [{ ...(exitSplit().steps[0] as object), state: "scanned", digest: hex(0x90), commitments: [hex(0xc1)], note: 7 } as PrivateConversion["steps"][number],
      exitSplit().steps[1] as PrivateConversion["steps"][number]],
  };
  const { conversions } = await open();
  await conversions.exclusive(() => conversions.begin(scanned));
  assert.deepEqual(conversions.heldNotes(), [7]);
  const w = world();
  w.state.notes = [];
  assert.equal((await conversions.advance(w)).stopped?.reason, "note_gone");
  assert.equal(w.state.proofs.length, 0);
});

test("writes are checked before they are stored, and a failed write refuses further steps", async () => {
  const { conversions, store } = await open();
  const w = world();
  await beginWithSplit(conversions, w);
  const before = [...store.records.values()].map((bytes) => [...bytes].join(","));
  await assert.rejects(conversions.exclusive(() => conversions.editStep(1, (step) => { step.state = "sent"; })), /damaged/);
  assert.deepEqual([...store.records.values()].map((bytes) => [...bytes].join(",")), before);
  store.failWrites = true;
  await assert.rejects(conversions.exclusive(() => conversions.setPaused(true)), /disk full/);
  store.failWrites = false;
  await assert.rejects(conversions.advance(w), /write outcome is unknown/);
});

test("stored conversions are checked strictly", async () => {
  const bad = [
    { ...enterSplit(), steps: [enterSplit().steps[1]] },
    { ...enterSplit(), steps: [enterSplit().steps[0], { ...(enterSplit().steps[1] as object), coins: [`${hex(1)}:0`] }] },
    { ...exitSplit(), steps: [exitSplit().steps[1], exitSplit().steps[0]] },
    { ...exitSplit(), direction: "enter" },
  ];
  for (const conversion of bad) {
    const { conversions } = await open();
    await assert.rejects(conversions.exclusive(() => conversions.begin(conversion as PrivateConversion)), /damaged/);
  }
  const store = new Store();
  store.records.set("conversions", new TextEncoder().encode(JSON.stringify({ version: 1, active: bad[0], history: [] })));
  await assert.rejects(open(store), /damaged/);
});

test("only steps between their transactions may end a conversion, and the held outputs follow the steps", () => {
  const conversion = enterSplit();
  assert.equal(currentConversionStep(conversion), 0);
  assert.equal(conversionEndable(conversion), false);
  assert.deepEqual(conversionHeldKeys(conversion), [SPLIT_KEY]);
  (conversion.steps[0] as { state: string }).state = "final";
  assert.equal(conversionEndable(conversion), true);
  Object.assign(conversion.steps[1] as object, { state: "sent", digest: hex(3) });
  assert.equal(conversionEndable(conversion), false);
  assert.deepEqual(conversionHeldKeys(conversion), []);
});

test("an exact ENTER splits only without coins that hold the amount and the fee exactly", () => {
  const largestFirst = (amount: bigint) => (coins: { amount: bigint }[]) => {
    const order = coins.map((coin, index) => [coin.amount, index] as const).sort((a, b) => (a[0] > b[0] ? -1 : 1));
    let total = 0n;
    const inputs: number[] = [];
    for (const [value, index] of order) {
      total += value;
      inputs.push(index);
      if (total >= amount + FEE) return { inputs, rest_atoms: (total - amount - FEE).toString() };
    }
    return { problem: "not_enough" };
  };
  const coin = (amount: bigint) => ({ amount });
  const plan = (coins: { amount: bigint }[]) => planExactEnter({ coins, amountAtoms: 1000n, feeAtoms: FEE, planner: largestFirst(1000n) });
  assert.deepEqual(plan([coin(67_938_999_750_904n), coin(150n)]), { split: 1030n });
  assert.deepEqual(plan([coin(67_938_999_750_904n), coin(1030n)]), { coins: [coin(1030n)] });
  assert.equal((plan([coin(600n), coin(430n)]) as { coins: unknown[] }).coins.length, 2);
  assert.deepEqual(plan([coin(150n)]), { problem: "not_enough", neededAtoms: 1030n });
});

test("an exact EXIT pays exact notes directly, splits them otherwise, and adds a second note when needed", () => {
  const note = (leaf: number, valueAtoms: bigint) => ({ note: leaf, valueAtoms });
  const plan = (notes: { note: number; valueAtoms: bigint }[], amountAtoms: bigint) =>
    planExactExit({ notes, amountAtoms, exitFeeAtoms: FEE, transferFeeAtoms: FEE, minimumAtoms: 10n });
  assert.deepEqual(plan([note(1, 530n), note(2, 900n)], 500n), { notes: [1] });
  assert.deepEqual(plan([note(1, 300n), note(2, 230n)], 500n), { notes: [1, 2] });
  assert.deepEqual(plan([note(1, 1000n), note(2, 900n)], 500n), { transfer: 530n });
  assert.deepEqual(plan([note(1, 1000n)], 500n), { topup: 10n, transfer: 530n });
  assert.deepEqual(plan([note(1, 1000n)], 970n), { notes: [1] });
  assert.equal((plan([note(1, 1000n)], 965n) as { problem?: string }).problem, "not_enough");
  assert.deepEqual(plan([note(1, 400n), note(2, 300n)], 800n), { problem: "not_enough", mostAtoms: 670n });
});
