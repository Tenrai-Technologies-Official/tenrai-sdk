import {testOutcomes} from "./support/outcomes.ts";
import {testFinalityGuard,testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { TenraiClient, parseTrai } from "../src/index.ts";
import { TenraiWalletError } from "../src/errors.ts";
import { Wallet, type PrivateNotesOptions, type PrivateNotesStore, type PublicTransfersStore, type SignedTransfer } from "../src/wallet/index.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";
import { capturedPublicClient } from "./support/captured-public-lifecycle.ts";
import { readCertifiedNativeCapture, type CertifiedNativeCapture } from "./support/certified-native-capture.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";

let certified: CertifiedNativeCapture | undefined;
/** The certified public case of the native capture: its wallet, its chain and one real input. */
function captured() {
  certified ??= readCertifiedNativeCapture();
  return { capture: certified, entry: certified.public_cases[0]! };
}
/** The captured wallet's entropy, which the caller zeroes. */
function capturedEntropy(): Uint8Array {
  return Uint8Array.from(Buffer.from(captured().entry.wallet_entropy_hex, "hex"));
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function provider() {
  let owned = false, row: Uint8Array | null = null, reads = 0, writes = 0;
  let fail = false; let hold: ReturnType<typeof deferred<void>> | undefined;
  let noticed = deferred<void>();
  let absent: (() => Promise<void>) | undefined;
  const store: PrivateNotesStore = {id:"public-journal-tests",outcomes:testOutcomes(),
    async acquireSendsLease() {
      if (owned) throw new Error("the account journal is already owned"); owned = true;
      return { release() { owned = false; } };
    },
    async read() { assert.equal(owned, true); return null; },
    async write() { assert.equal(owned, true); },
  };
  const publicTransfers: PublicTransfersStore = { chainId: captured().entry.verified_head.chain_id,
    async read() { assert.equal(owned, true); reads += 1; return row?.slice() ?? null; },
    async checkAbsent() { assert.equal(owned, true); await absent?.(); },
    async write(bytes) {
      assert.equal(owned, true); writes += 1; const captured = bytes.slice();
      if (hold) { noticed.resolve(); await hold.promise; }
      if (fail) throw new Error("durable commit aborted");
      row = captured;
    },
  };
  const options: PrivateNotesOptions = { store, publicTransfers, genesisManifest: captured().capture.genesis_manifest };
  return { options, read: () => row?.slice() ?? null, set: (value: Uint8Array) => { row = value.slice(); },
    counts: () => ({ reads, writes, owned }), fail: () => { fail = true; },
    holdNext() { hold = deferred<void>(); noticed = deferred<void>(); return noticed.promise; },
    commit() { const waiting = hold; hold = undefined; waiting?.resolve(); },
    abort() { fail = true; const waiting = hold; hold = undefined; waiting?.reject(new Error("durable commit aborted")); },
    absent(check: () => Promise<void>) { absent = check; },
  };
}
/** The captured wallet on the captured chain, without a journal unless `storage` gives it one. */
async function captureWallet(storage?: ReturnType<typeof provider>, passphrase = ""): Promise<Wallet> {
  const wasm = await protocolBindings(), entropy = capturedEntropy();
  try {
    return await Wallet.fromMnemonic(wasm.mnemonicFromEntropy(entropy), { publicCoinStore: testPersistentPublicCoins, network: "development",
      genesisManifest: captured().capture.genesis_manifest, finalityStore: await testFinalityGuard(), passphrase,
      ...(storage ? { privateStore: () => storage.options } : {}) });
  } finally { entropy.fill(0); }
}
function open(storage: ReturnType<typeof provider>, passphrase = "") {
  return captureWallet(storage, passphrase);
}
function clientFor(_wallet: Wallet) {
  const fixture = capturedPublicClient(captured().entry);
  return { client: fixture.client, routes: fixture.routes, seen: fixture.seen };
}

// Real wallet/native Root encryption/signatures, with object-local storage and HTTP-response doubles.
test("durable empty public initialization completes before factory return without any node/prover work", async () => {
  const storage = provider(); let checked = false;
  storage.absent(async () => { assert.equal(storage.counts().owned, true); checked = true; });
  const wallet = await open(storage);
  assert.equal(checked, true); assert.equal(storage.counts().writes, 1);
  assert.ok(storage.read()!.byteLength >= 40); assert.deepEqual(wallet.openTransfers(), []);
  await wallet.close(); assert.equal(storage.counts().owned, false);
});

test("a retained earlier unknown journal prevents empty initialization and releases ownership", async () => {
  const storage = provider(); storage.absent(async () => { throw new Error("earlier public records need recovery"); });
  await assert.rejects(open(storage), /earlier public records/);
  assert.equal(storage.counts().writes, 0); assert.equal(storage.counts().owned, false); assert.equal(storage.read(), null);
});

test("a second wallet fails before restore/planning until the first owner's close drains", async () => {
  const storage = provider(); const wallet = await open(storage); const before = storage.counts();
  await assert.rejects(open(storage), /already owned/);
  assert.deepEqual(storage.counts(), before);
  await wallet.close(); const next = await open(storage); await next.close();
});

test("tampered or wrong-full-root public ciphertext fails before any public planning and preserves bytes", async () => {
  const storage = provider(); const wallet = await open(storage); await wallet.close();
  const genuine = storage.read()!; const damaged = genuine.slice(); damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1; storage.set(damaged);
  await assert.rejects(open(storage), /cannot be authenticated/); assert.deepEqual(storage.read(), damaged); assert.equal(storage.counts().owned, false);
  storage.set(genuine); await assert.rejects(open(storage, "another full recovery passphrase"), /cannot be authenticated/);
  assert.deepEqual(storage.read(), genuine); assert.equal(storage.counts().owned, false);
});

test("public request success without commit cannot POST, and transaction abort keeps the prior durable row", async () => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  let posts = 0; routes["POST /v1/transactions"] = () => { posts += 1; throw new Error("POST must follow commit"); };
  const prepared = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
  const before = storage.read(); const waiting = storage.holdNext(); const sending = wallet.submit(client, prepared);
  const rejected = assert.rejects(sending, { code: "unconfirmed" });
  await waiting; assert.equal(posts, 0); assert.deepEqual(storage.read(), before);
  storage.abort(); await rejected; assert.equal(posts, 0); assert.deepEqual(storage.read(), before);
  await wallet.close();
});

test("close during durable public write holds ownership and restored original bytes after commit produce no late POST", async () => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  let posts = 0; routes["POST /v1/transactions"] = () => { posts += 1; return apiError(503, "unavailable", "not expected"); };
  const prepared = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
  const waiting = storage.holdNext(); const sending = wallet.submit(client, prepared); const rejected = assert.rejects(sending, { code: "unconfirmed" });
  await waiting; const original = wallet.openTransfers()[0]?.wireHex; assert.ok(original);
  const closing = wallet.close(); await assert.rejects(open(storage), /already owned/);
  storage.commit(); await rejected; await closing; assert.equal(posts, 0);
  const next = await open(storage); assert.equal(next.openTransfers()[0]?.wireHex, original);
  assert.equal(next.openTransfers()[0]?.transactionId, prepared.transactionId); await next.close();
});

test("actual HTTP ACK-loss then refusal and restart retry use only the durably retained original signed bytes", async (context) => {
  const storage = provider(); const wallet = await open(storage); const { routes } = clientFor(wallet); const wires: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const wire = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { wire_hex: string }).wire_hex; wires.push(wire);
    response.setHeader("content-type", "application/json"); response.statusCode = wires.length === 1 ? 504 : 409;
    response.end(JSON.stringify({ api_version: 1, code: wires.length === 1 ? "unavailable" : "conflict", message: "uncertain original", reason: "input_missing", retry_after_millis: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address(); assert.ok(address && typeof address === "object");
  routes["POST /v1/transactions"] = ({ body }) => fetch(`http://127.0.0.1:${address.port}/v1/transactions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0, requestsPerSecond: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n };
  const prepared = await wallet.prepare(client, request);
  routes[`GET /v1/transactions/${prepared.transactionId}/status`] = () => apiError(404, "not_found", "unknown");
  await assert.rejects(wallet.submit(client, prepared), { code: "unconfirmed" });
  const original = wallet.openTransfers()[0]?.wireHex; assert.equal(original, wires[0]); assert.equal(wallet.openTransfers()[0]?.needsReview, true);
  await wallet.close();
  const next = await open(storage); await assert.rejects(next.retryPublic(client, prepared.transactionId), { code: "unconfirmed" });
  assert.deepEqual(wires, [original, original]);
  assert.equal(next.openTransfers()[0]?.wireHex, original); assert.equal(next.openTransfers()[0]?.needsReview, true);
  await assert.rejects(next.prepare(client, request), { code: "insufficient" });
  assert.equal(wires.length, 2); await next.close();
});

test("a failed/finalized status after a POST error never clears sticky uncertainty", async () => {
  for (const lifecycle of ["failed", "finalized"] as const) {
    const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
    const prepared = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
    routes["POST /v1/transactions"] = () => apiError(409, "conflict", "uncertain original");
    routes[`GET /v1/transactions/${prepared.transactionId}/status`] = () => json({ api_version: 1, transaction_id: prepared.transactionId, lifecycle,
      observed_work: null, registered_cut: null, finalized_cut: { height: captured().entry.manifest.finalized.height }, failure: lifecycle === "failed" ? "conflict" : null });
    await assert.rejects(wallet.submit(client, prepared), { code: "unconfirmed" });
    const original = wallet.openTransfers()[0]?.wireHex; assert.ok(original);
    assert.equal(wallet.openTransfers()[0]?.needsReview, true); await wallet.close();
    const restored = await open(storage); assert.equal(restored.openTransfers()[0]?.wireHex, original); await restored.close();
  }
});

test("authenticated malformed journal JSON and coherently altered metadata never restore holds from another original frame", async () => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  const prepared = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
  routes["POST /v1/transactions"] = () => apiError(409, "conflict", "uncertain original");
  await assert.rejects(wallet.submit(client, prepared), { code: "unconfirmed" }); await wallet.close();
  const wasm = await protocolBindings(); const entropy = capturedEntropy(); const root = new wasm.WalletRoot(entropy, ""); entropy.fill(0);
  const genesis = captured().capture.genesis_manifest;
  const codec = root as unknown as { sealStoreRecord(network: string, manifest: string | undefined, account: number, id: string, value: Uint8Array): Uint8Array;
    openStoreRecord(network: string, manifest: string | undefined, account: number, id: string, value: Uint8Array): Uint8Array };
  try {
    const genuine = storage.read()!; const plain = codec.openStoreRecord("development", genesis, 0, "tenrai_public_transfers", genuine);
    const original = JSON.parse(new TextDecoder().decode(plain)) as { format: number; entries: Record<string, unknown>[] }; plain.fill(0);
    for (const raw of ["{", JSON.stringify({ format: 1, entries: [{ ...original.entries[0], validUntil: "1" }] }),
      JSON.stringify({ format: 1, entries: [{ ...original.entries[0], transactionId: "ab".repeat(48) }] })]) {
      storage.set(codec.sealStoreRecord("development", genesis, 0, "tenrai_public_transfers", new TextEncoder().encode(raw)));
      const before = storage.read(); await assert.rejects(open(storage), /cannot be authenticated/); assert.deepEqual(storage.read(), before);
    }
  } finally { root.free(); }
});


test("an authenticated committed first-ACK phase survives reopen without inventing a new ambiguity", async () => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  const prepared = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
  routes["POST /v1/transactions"] = () => json({ api_version: 1, transaction_id: prepared.transactionId, lifecycle: "processing" });
  await wallet.submit(client, prepared); assert.equal(wallet.openTransfers()[0]?.needsReview, false);
  await wallet.close();
  const reopened = await open(storage);
  assert.equal(reopened.openTransfers()[0]?.transactionId, prepared.transactionId);
  assert.equal(reopened.openTransfers()[0]?.needsReview, false, "only the authenticated journal can preserve the committed direct-ACK phase");
  await reopened.close();
});


test("without a durable journal a review hands out no signed bytes, and nothing sends or exports it", async () => {
  const wallet = await captureWallet();
  try {
    const { client, seen } = clientFor(wallet);
    const request = { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n };
    const prepared = await wallet.prepare(client, request);
    assert.equal("wireHex" in prepared, false); assert.ok(Object.isFrozen(prepared));
    await assert.rejects(wallet.send(client, request), /durable public journal/);
    await assert.rejects(wallet.submit(client, prepared), /durable public journal/);
    await assert.rejects(wallet.exportSigned(prepared), /durable public journal/);
    assert.equal(seen.includes("POST /v1/transactions"), false);
    assert.deepEqual(wallet.openTransfers(), []);
  } finally { await wallet.close(); }
});

test("a review holds nothing back, writes nothing durable and two reviews may take the same coin", async () => {
  const storage = provider(); const wallet = await open(storage); const { client } = clientFor(wallet);
  const writes = storage.counts().writes;
  const first = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
  const second = await wallet.prepare(client, { to: wallet.address(6), amount: parseTrai("2"), feePerMass: 1n });
  for (const review of [first, second]) { assert.equal("wireHex" in review, false); assert.equal(review.inputs, 1); }
  assert.equal(storage.counts().writes, writes); assert.deepEqual(wallet.openTransfers(), []);
  await wallet.close();
  const next = await open(storage); assert.deepEqual(next.openTransfers(), []);
  assert.equal((await next.prepare(client, { to: next.address(5), amount: parseTrai("2.5"), feePerMass: 1n })).inputs, 1);
  await next.close();
});

test("exported bytes leave only once their hold is durable, survive a restart and are never sent by the wallet", async (t) => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  let posts = 0; routes["POST /v1/transactions"] = () => { posts += 1; return apiError(503, "unavailable", "not expected"); };
  const request = { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n };
  const prepared = await wallet.prepare(client, request);
  const waiting = storage.holdNext(); let handed: SignedTransfer | undefined;
  const exporting = wallet.exportSigned(prepared).then((value) => { handed = value; return value; });
  await waiting; assert.equal(handed, undefined, "no bytes before the hold is durable");
  storage.commit(); const signed = await exporting;
  const held = wallet.openTransfers()[0];
  assert.equal(held?.transactionId, prepared.transactionId); assert.equal(held?.wireHex, signed.wireHex);
  assert.equal(held?.exported, true); assert.equal(held?.needsReview, true);
  assert.equal((await wallet.exportSigned(prepared)).wireHex, signed.wireHex);
  await assert.rejects(wallet.prepare(client, request), { code: "insufficient" });
  await wallet.close();
  const next = await open(storage);
  assert.equal(next.openTransfers()[0]?.wireHex, signed.wireHex); assert.equal(next.openTransfers()[0]?.exported, true);
  await assert.rejects(next.prepare(client, request), { code: "insufficient" });
  const now = Date.now(); t.mock.method(Date, "now", () => now + 60_000);
  assert.deepEqual(await next.resend(client), []); assert.equal(posts, 0);
  await next.close();
});

test("a failed durable hold keeps the signed bytes inside and stops spending until the journal reopens", async () => {
  const storage = provider(); const wallet = await open(storage); const { client } = clientFor(wallet);
  const request = { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n };
  const prepared = await wallet.prepare(client, request);
  storage.fail();
  await assert.rejects(wallet.exportSigned(prepared), (error: unknown) =>
    error instanceof TenraiWalletError && error.code === "unconfirmed" && !("wireHex" in error.details));
  await assert.rejects(wallet.prepare(client, request), /restored before spending/);
  await wallet.close();
});

test("an exported transfer submitted after all keeps its original through a lost answer and a restart", async (t) => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  const request = { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n };
  const prepared = await wallet.prepare(client, request); const signed = await wallet.exportSigned(prepared);
  const wires: string[] = [];
  routes["POST /v1/transactions"] = ({ body }) => { wires.push((body as { wire_hex: string }).wire_hex); throw new TypeError("answer lost"); };
  routes[`GET /v1/transactions/${prepared.transactionId}/status`] = () => apiError(404, "not_found", "unknown");
  await assert.rejects(wallet.submit(client, prepared), { code: "unconfirmed" });
  assert.deepEqual(wires, [signed.wireHex]); assert.equal(wallet.openTransfers()[0]?.exported, undefined);
  await wallet.close();
  const next = await open(storage); assert.equal(next.openTransfers()[0]?.wireHex, signed.wireHex);
  const now = Date.now(); t.mock.method(Date, "now", () => now + 60_000);
  await next.resend(client); assert.deepEqual(wires, [signed.wireHex, signed.wireHex]);
  await assert.rejects(next.prepare(client, request), { code: "insufficient" });
  await next.close();
});

test("a second review of an exported coin can be neither sent nor exported, and of two racing spends one wins", async () => {
  const storage = provider(); const wallet = await open(storage); const { client, routes } = clientFor(wallet);
  let posts = 0; routes["POST /v1/transactions"] = () => { posts += 1; return apiError(503, "unavailable", "not expected"); };
  const first = await wallet.prepare(client, { to: wallet.address(5), amount: parseTrai("1"), feePerMass: 1n });
  const second = await wallet.prepare(client, { to: wallet.address(6), amount: parseTrai("1"), feePerMass: 1n });
  await wallet.exportSigned(first);
  await assert.rejects(wallet.submit(client, second), /holds these outputs/);
  await assert.rejects(wallet.exportSigned(second), /holds these outputs/);
  assert.equal(posts, 0); assert.equal(wallet.openTransfers().length, 1); await wallet.close();

  const racing = provider(); const other = await open(racing); const raced = clientFor(other);
  const exported = await other.prepare(raced.client, { to: other.address(5), amount: parseTrai("1"), feePerMass: 1n });
  const sent = await other.prepare(raced.client, { to: other.address(6), amount: parseTrai("1"), feePerMass: 1n });
  raced.routes["POST /v1/transactions"] = () => json({ api_version: 1, transaction_id: sent.transactionId, lifecycle: "processing" });
  const results = await Promise.allSettled([other.exportSigned(exported), other.submit(raced.client, sent)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const winner = results[0].status === "fulfilled" ? exported : sent;
  assert.deepEqual(other.openTransfers().map((entry) => entry.transactionId), [winner.transactionId]);
  await other.close();
});
