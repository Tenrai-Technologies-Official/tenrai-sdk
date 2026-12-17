import { managedProvider } from "./support/managed-wallet.ts";
import { testFinalityGuard, testPersistentPublicCoins } from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { memorySendsLease } from "./support/private-store.ts";
import { test } from "node:test";
import { TenraiClient, parseTrai, type TransactionManifest } from "../src/index.ts";
import { Wallet } from "../src/wallet/index.ts";
import type { PrivateNotesStore } from "../src/wallet/private-notes.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";
import { MNEMONIC, manifest, node, nodeInfo } from "./support/wallet.ts";
import { json, routedFetch } from "./support/fetch.ts";

const DIGEST = "ab".repeat(48);
const INPUT = `${"1".repeat(96)}:0`;
function developmentNode(wallet: Wallet, options: { coins?: bigint[] } = {}) {
  const development: TransactionManifest = { ...manifest, network: "development", chain_id: "de".repeat(48) };
  return { ...node(wallet, options), "GET /v1/transactions/manifest": () => json(development), "GET /v1/node/info": () => json(nodeInfo(development)) };
}
const INFO = { digest: DIGEST, class: "enter", valid_from_height: 40, valid_until_height: 400,output_commitments:[],
  inputs: [{ transaction_id: "1".repeat(96), output_index: 0 }] };

async function journal() {
  const wasm = await protocolBindings();
  const entropy = wasm.mnemonicEntropy(MNEMONIC);
  const root = new wasm.WalletRoot(entropy, "");
  entropy.fill(0);
  let sealed: Uint8Array;
  try {
    const scan = new wasm.PrivateScan(root, "development", undefined, 0, undefined, undefined);
    try {
      // This fixture tests actual wallet-key journal encryption and bootstrap, not ZK/canonical-frame verification.
      sealed = scan.sealSends(new TextEncoder().encode(JSON.stringify({ entries: [{ digest: DIGEST, kind: "enter", route: "enters", amountAtoms: "1", feeAtoms: "7",
        validUntil: 400, sources: [], inputs: [INPUT], to: null, stage: "sending", time: 1, ownNoteCommitments: [], frameHex: "f077" }], done: [], nextLeaf: null, expected: [],version:1 })));
    } finally { scan.free(); }
  } finally { root.free(); }
  const provider = managedProvider("de".repeat(48));
  const publicTransfers = provider.publicTransfers!;
  const store: PrivateNotesStore = {
    ...provider.store,
    async read(name) { return name === "sends" ? sealed.slice() : null; },
    async write(name, value) { if (name === "sends") sealed = value.slice(); },
  };
  return { wasm, store, publicTransfers, damage: () => { sealed[sealed.length - 1] = sealed[sealed.length - 1]! ^ 1; } };
}

test("factory restoration fences public selection before the first privateNotes call and survives private.close", async (t) => {
  const { wasm, store, publicTransfers } = await journal();
  // Genuine native frame parsing has independent Rust tests; keep this wallet-selection fixture small.
  t.mock.method(wasm.PrivateScan.prototype as unknown as { statementFrameInfo(frame: string): string }, "statementFrameInfo", () => JSON.stringify(INFO));
  let restored = false;
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development", privateStore: async (owner) => {
    assert.equal(owner.network, "development");
    assert.equal(owner.account, 0);
    assert.match(owner.address, /^dtrai1/);
    assert.match(owner.fingerprint, /^TRAI-/);
    return { publicTransfers, store: { ...store, async read(name: "state" | "mark" | "sends") { restored = true; return store.read(name); } } };
  } });
  assert.equal(restored, true);
  const { fetch } = routedFetch(developmentNode(wallet, { coins: [300_000_000n] }));
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1") }), { code: "insufficient" });
  const notes = await wallet.privateNotes(client);
  await notes.close();
  await assert.rejects(wallet.send(client, { to: wallet.address(5), amount: parseTrai("1") }), { code: "insufficient" });
  await wallet.close();
});

test("damaged encrypted pending state stops factory open and leaves an explicit wallet spend fence", async () => {
  const c = await journal();
  c.damage();
  await assert.rejects(Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development", privateStore: () => ({ store: c.store, publicTransfers:c.publicTransfers }) }));
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development" });
  await assert.rejects(wallet.restorePrivatePending({ store: c.store, publicTransfers:c.publicTransfers }));
  const { fetch, seen } = routedFetch(developmentNode(wallet));
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1") }), /must be restored/);
  await assert.rejects(wallet.resend(client), /must be restored/);
  assert.equal(seen.length, 0, "failed restore rejects before planning or broadcasting");
  await wallet.close();
});

test("restoring an ENTER after public preparation prevents submitting the earlier conflicting transfer", async (t) => {
  const { wasm, store, publicTransfers } = await journal();
  t.mock.method(wasm.PrivateScan.prototype as unknown as { statementFrameInfo(frame: string): string }, "statementFrameInfo", () => JSON.stringify(INFO));
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development" });
  const { fetch, seen } = routedFetch(developmentNode(wallet, { coins: [300_000_000n] }));
  const client = new TenraiClient({ fetch, retries: 0 });
  const prepared = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1") });
  await wallet.restorePrivatePending({ store, publicTransfers });
  await assert.rejects(wallet.submit(client, prepared), /holds these outputs/);
  assert.equal(seen.includes("POST /v1/transactions"), false);
  await wallet.close();
});

test("same backend rejects another wallet before restoration; closed private view reuses one retained provider", async (t) => {
  const { wasm, store, publicTransfers } = await journal();
  t.mock.method(wasm.PrivateScan.prototype as unknown as { statementFrameInfo(frame: string): string }, "statementFrameInfo", () => JSON.stringify(INFO));
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development", privateStore: () => ({ store, publicTransfers }) });
  await assert.rejects(Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development", privateStore: () => ({ store, publicTransfers }) }), /already owned/);
  const client = new TenraiClient({ fetch: routedFetch(developmentNode(wallet)).fetch, retries: 0 });
  const [first, same] = await Promise.all([wallet.privateNotes(client), wallet.privateNotes(client)]);
  assert.equal(first, same, "one wallet cannot create two concurrent journal snapshots");
  await assert.rejects(wallet.restorePrivatePending({ store: { ...store },publicTransfers }), /switching its private journal/);
  await first.close();
  const again = await wallet.privateNotes(client);
  assert.notEqual(again, first);
  assert.equal(again.onTheWay()[0]?.frameHex, "f077");
  await wallet.close();
  const reopened = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development", privateStore: () => ({ store, publicTransfers }) });
  await reopened.close();
});

test("closing during mandatory restore defers root free and prevents later scan construction/spending", async (t) => {
  const wasm = await protocolBindings();
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development" });
  let freed = 0;
  const original = wasm.WalletRoot.prototype.free;
  t.mock.method(wasm.WalletRoot.prototype, "free", function (this: InstanceType<typeof wasm.WalletRoot>) { freed += 1; return original.call(this); });
  let finish: () => void = () => {};
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const store: PrivateNotesStore = {id:"restored-memory", acquireSendsLease: memorySendsLease(),
    async read() { entered(); await new Promise<void>((resolve) => { finish = resolve; }); return null; }, async write() {} };
  const restoration = wallet.restorePrivatePending({ store });
  const ended = assert.rejects(restoration, /closed/);
  await started;
  const closing = wallet.close();
  assert.equal(freed, 0);
  finish();
  await ended;
  await closing;
  assert.equal(freed, 1);
});

test("a split output a conversion keeps for its ENTER is held from the first moment of a session", async () => {
  const wasm = await protocolBindings();
  const entropy = wasm.mnemonicEntropy(MNEMONIC);
  const root = new wasm.WalletRoot(entropy, "");
  entropy.fill(0);
  let sealed: Uint8Array;
  try {
    const scan = new wasm.PrivateScan(root, "development", undefined, 0, undefined, undefined);
    try {
      sealed = scan.sealSends(new TextEncoder().encode(JSON.stringify({ version: 1, history: [], active: {
        id: "a".repeat(32), direction: "enter", amountAtoms: "1", to: null, created: 1, paused: false, steps: [
          { kind: "split", state: "final", valueAtoms: "8", feeAtoms: "4", transactionId: "1".repeat(96), outputIndex: 0, address: "dtrai1self", validUntil: 400 },
          { kind: "enter", state: "ready", amountAtoms: "1", feeAtoms: "7", to: null, coins: [], digest: null, attempts: 0 },
        ] } })));
    } finally { scan.free(); }
  } finally { root.free(); }
  const provider = managedProvider("de".repeat(48));
  const store: PrivateNotesStore = {
    ...provider.store,
    async read(name) { return name === "conversions" ? sealed.slice() : null; },
    async write(name, value) { if (name === "conversions") sealed = value.slice(); },
  };
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, finalityStore: await testFinalityGuard(), network: "development",
    privateStore: () => ({ store, publicTransfers: provider.publicTransfers! }) });
  const { fetch } = routedFetch(developmentNode(wallet, { coins: [300_000_000n] }));
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1") }), { code: "insufficient" },
    "the split output waits for its ENTER and no payment may take it");
  await wallet.close();
});
