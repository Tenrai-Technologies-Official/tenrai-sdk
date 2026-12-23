import assert from "node:assert/strict";
import { test } from "node:test";
import { burnAddress } from "../src/address.ts";
import { recipientPayloads } from "../src/wallet/index.ts";
import { VALIDITY_CUTS } from "../src/wallet/plan.ts";
import type { SignedTransfer } from "../src/wallet/types.ts";
import type { OpenTransfer } from "../src/wallet/wallet.ts";
import { capturedPublicLifecycle } from "./support/captured-public-lifecycle.ts";
import { apiError, json } from "./support/fetch.ts";

type Fixture = Awaited<ReturnType<typeof capturedPublicLifecycle>>;
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
function verify(f: Fixture, wireHex: string): string {
  f.wasm.verifyTransaction(bytes(wireHex), JSON.stringify([{ address: f.coin.address, amount: f.coin.amount }]), undefined, JSON.stringify(f.entry.manifest));
  const document = JSON.parse(f.wasm.inspectTransaction(bytes(wireHex), f.wasm.validateManifest(JSON.stringify(f.entry.manifest)))) as { transaction_id: string };
  return document.transaction_id;
}
function wire(body: unknown): string {
  assert.ok(body && typeof body === "object" && "wire_hex" in body && typeof body.wire_hex === "string");
  return body.wire_hex;
}
function artifact(f: Fixture, prepared: SignedTransfer): OpenTransfer {
  const manifest = f.wasm.validateManifest(JSON.stringify(f.entry.manifest));
  const value = JSON.parse(f.wasm.inspectTransaction(bytes(prepared.wireHex), manifest)) as {
    body: { inputs: { transaction_id: string; output_index: string | number }[] };
  };
  return { transactionId: prepared.transactionId, wireHex: prepared.wireHex, manifest, validUntil: prepared.validUntil, sentAt: 1,
    spends: value.body.inputs.map((input) => ({ key: input.transaction_id + ":" + input.output_index, address: f.owner })) };
}

test("captured ordinary multi-recipient preparation signs real input facts and preserves payload positions", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open(), first = f.amount / 8n, second = f.amount / 9n;
    const prepared = await wallet.prepare(f.client, { feePerMass: f.feePerMass, payments: [
      { to: wallet.address(5), amount: first, payload: "Rent" }, { to: wallet.address(6), amount: second },
      { to: wallet.address(7), amount: 1n, payload: Uint8Array.from([0, 255]) },
    ] });
    assert.equal(wallet.openTransfers().length, 0, "a review holds nothing");
    const signed = await wallet.exportSigned(prepared);
    assert.equal(verify(f, signed.wireHex), prepared.transactionId);
    assert.equal(prepared.amount, first + second + 1n);
    assert.equal(prepared.amount + prepared.fee + prepared.change, f.amount);
    const view = JSON.parse(f.wasm.inspectTransaction(bytes(signed.wireHex), f.wasm.validateManifest(JSON.stringify(f.entry.manifest)))) as { body: { payload_hex: string } };
    assert.deepEqual(recipientPayloads(view.body.payload_hex), [
      { output: 0, payloadHex: "52656e74", text: "Rent" }, { output: 2, payloadHex: "00ff", text: null },
    ]);
    assert.equal(f.counts().submissions, 0);
    assert.equal(wallet.openTransfers()[0]?.exported, true, "an exported signature is held, not sent");
  } finally { await f.close(); }
});

test("captured max-send uses the actual single input and payload fee without a fabricated extra coin", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open(), to = wallet.address(5), feePerMass = f.feePerMass;
    const maximum = await wallet.maxSendable(f.client, { to, feePerMass });
    assert.ok(maximum > 0n && maximum < f.amount);
    const prepared = await wallet.prepare(f.client, { to, amount: maximum, feePerMass });
    assert.equal(prepared.amount + prepared.fee, f.amount);
    assert.equal(prepared.change, 0n);
    assert.ok(await wallet.maxSendable(f.client, { to, feePerMass, payload: "x".repeat(500) }) < maximum);
    assert.equal(wallet.openTransfers().length, 0);
    assert.equal(verify(f, (await wallet.exportSigned(prepared)).wireHex), prepared.transactionId);
  } finally { await f.close(); }
});

test("captured managed burn commits its genuine original before advisory POST acknowledgement and retains its input", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open(); let posted = 0;
    f.routes["POST /v1/transactions"] = async ({ body }) => {
      const original = wallet.openTransfers()[0]; assert.ok(original);
      assert.equal(original.wireHex, wire(body));
      assert.ok(await f.committedPublicBytes() instanceof Uint8Array, "actual strict SQLite commit precedes POST");
      posted++;
      return json({ api_version: 1, transaction_id: verify(f, original.wireHex), lifecycle: "processing" });
    };
    const sent = await wallet.burn(f.client, { amount: f.amount / 4n, feePerMass: f.feePerMass });
    assert.equal(posted, 1);
    assert.equal(sent.amount + sent.fee + sent.change, f.amount);
    const inspected = JSON.parse(f.wasm.inspectTransaction(bytes(sent.wireHex), f.wasm.validateManifest(JSON.stringify(f.entry.manifest)))) as { body: { outputs: { address: string; amount: string }[] } };
    const burned = inspected.body.outputs.filter((output) => output.address === burnAddress("development"));
    assert.equal(burned.length, 1);
    assert.equal(BigInt(burned[0]!.amount), sent.amount);
    assert.equal(wallet.openTransfers()[0]?.transactionId, sent.transactionId);
    await assert.rejects(wallet.send(f.client, { to: wallet.address(6), amount: 1n, feePerMass: f.feePerMass }), /Not enough|not enough|insufficient|held/);
    assert.equal(posted, 1, "a processing locator cannot authorize another spend");
  } finally { await f.close(); }
});

test("captured lost POST survives actual journal reopen and retryPublic sends identical bytes without another signature", { timeout: 60_000 }, async (t) => {
  const f = await capturedPublicLifecycle();
  const originalSign = f.wasm.WalletRoot.prototype.sign; let signatures = 0;
  const instrument = t.mock.method(f.wasm.WalletRoot.prototype, "sign", function(this: InstanceType<typeof f.wasm.WalletRoot>, ...args: Parameters<typeof originalSign>) {
    signatures++; return originalSign.apply(this, args);
  });
  try {
    const wallet = await f.open(), posted: string[] = [];
    f.routes["POST /v1/transactions"] = ({ body }) => { posted.push(wire(body)); throw new TypeError("reply lost after possible admission"); };
    await assert.rejects(wallet.send(f.client, { to: wallet.address(5), amount: f.amount / 4n, feePerMass: f.feePerMass }), { code: "unconfirmed" });
    const original = wallet.openTransfers()[0]; assert.ok(original); verify(f, original.wireHex);
    const signed = signatures; assert.ok(signed > 0);
    const again = await f.reopen();
    assert.deepEqual(again.openTransfers(), [original]);
    f.routes["POST /v1/transactions"] = ({ body }) => { posted.push(wire(body)); return json({ api_version: 1, transaction_id: original.transactionId, lifecycle: "processing" }); };
    assert.equal((await again.retryPublic(f.client, original.transactionId)).transactionId, original.transactionId);
    assert.deepEqual(posted, [original.wireHex, original.wireHex]);
    assert.equal(signatures, signed);
    await assert.rejects(again.send(f.client, { to: again.address(6), amount: 1n, feePerMass: f.feePerMass }), /Not enough|not enough|insufficient|held/);
    assert.equal(posted.length, 2);
  } finally { instrument.mock.restore(); await f.close(); }
});

test("captured resend obeys its thirty-second pacing and retries only the immutable original", { timeout: 60_000 }, async (t) => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open(), posted: string[] = [];
    f.routes["POST /v1/transactions"] = ({ body }) => { posted.push(wire(body)); throw new TypeError("lost"); };
    await assert.rejects(wallet.send(f.client, { to: wallet.address(5), amount: f.amount / 4n, feePerMass: f.feePerMass }), { code: "unconfirmed" });
    const original = wallet.openTransfers()[0]; assert.ok(original);
    f.routes["GET /v1/transactions/" + original.transactionId + "/status"] = () => apiError(404, "not_found", "unknown pool locator");
    let busy = true;
    f.routes["POST /v1/transactions"] = ({ body }) => { posted.push(wire(body)); return busy ? apiError(503, "unavailable", "busy")
      : json({ api_version: 1, transaction_id: original.transactionId, lifecycle: "processing" }); };
    const start = Date.now(); let offset = 0;
    t.mock.method(Date, "now", () => start + offset);
    assert.deepEqual(await wallet.resend(f.client), []); assert.equal(posted.length, 1);
    offset = 30_000; assert.deepEqual(await wallet.resend(f.client), []); assert.equal(posted.length, 2);
    assert.deepEqual(await wallet.resend(f.client), []); assert.equal(posted.length, 2);
    offset = 60_000; busy = false;
    assert.deepEqual(await wallet.resend(f.client), [original.transactionId]);
    assert.deepEqual(posted, [original.wireHex, original.wireHex, original.wireHex]);
    assert.equal(wallet.openTransfers()[0]?.wireHex, original.wireHex);
  } finally { await f.close(); }
});

test("advisory finality or a later rejection never closes a genuine original without captured source coverage", { timeout: 60_000 }, async (t) => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open(); let posts = 0;
    f.routes["POST /v1/transactions"] = () => { posts++; throw new TypeError("lost"); };
    await assert.rejects(wallet.send(f.client, { to: wallet.address(5), amount: f.amount / 4n, feePerMass: f.feePerMass }), { code: "unconfirmed" });
    const original = wallet.openTransfers()[0]; assert.ok(original);
    f.routes["POST /v1/transactions"] = () => { posts++; return apiError(409, "conflict", "a later refusal is not non-execution proof"); };
    await assert.rejects(wallet.retryPublic(f.client, original.transactionId), { code: "unconfirmed" });
    assert.equal(wallet.openTransfers()[0]?.wireHex, original.wireHex);
    f.routes["GET /v1/transactions/" + original.transactionId + "/status"] = () => json({ api_version: 1, transaction_id: original.transactionId, lifecycle: "finalized" });
    f.routes["POST /v1/transactions/status"] = () => json({ api_version: 1, unknown: [],
      statuses: [{ transaction_id: original.transactionId, lifecycle: "finalized", finalized_cut: null }] });
    const start = Date.now(); t.mock.method(Date, "now", () => start + 30_000);
    assert.deepEqual(await wallet.resend(f.client), []);
    assert.equal(wallet.openTransfers()[0]?.resendPaused, true);
    assert.equal(wallet.openTransfers()[0]?.wireHex, original.wireHex);
    assert.equal(await wallet.unknownPublicOutcome(original.transactionId), null);
    assert.deepEqual(await wallet.reconcilePublic(f.client), [], "height3 cannot establish closure of a1800-cut signature");
    assert.equal(posts, 2);
  } finally { await f.close(); }
});

test("a lost strict journal commit acknowledgement cannot precede POST or erase the restored original", { timeout: 60_000 }, async () => {
  let armed = false;
  const f = await capturedPublicLifecycle({ afterPublicCommit() { if (armed) { armed = false; throw new Error("strict COMMIT acknowledgement lost"); } } });
  try {
    const wallet = await f.open(); let posts = 0;
    f.routes["POST /v1/transactions"] = () => { posts++; return apiError(503, "unavailable", "must not POST"); };
    armed = true;
    await assert.rejects(wallet.send(f.client, { to: wallet.address(5), amount: f.amount / 4n, feePerMass: f.feePerMass }), { code: "unconfirmed" });
    const original = wallet.openTransfers()[0]; assert.ok(original); verify(f, original.wireHex);
    assert.equal(posts, 0);
    const again = await f.reopen();
    assert.equal(again.openTransfers()[0]?.wireHex, original.wireHex);
    await assert.rejects(again.send(f.client, { to: again.address(6), amount: 1n, feePerMass: f.feePerMass }), /Not enough|not enough|insufficient|held/);
    assert.equal(posts, 0);
  } finally { await f.close(); }
});

test("the same physical captured journal admits one wallet lease and preserves exact originals after release", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open();
    await assert.rejects(f.openPeer(), /owned|already/);
    f.routes["POST /v1/transactions"] = () => { throw new TypeError("lost"); };
    await assert.rejects(wallet.send(f.client, { to: wallet.address(5), amount: f.amount / 4n, feePerMass: f.feePerMass }), { code: "unconfirmed" });
    const original = wallet.openTransfers()[0]; assert.ok(original);
    const again = await f.reopen();
    assert.deepEqual(again.openTransfers(), [original]);
    assert.equal(await again.unknownPublicOutcome(original.transactionId), null);
  } finally { await f.close(); }
});

test("genuinely signed conflicting recovery originals cannot install a partial prefix of reservations", { timeout: 60_000 }, async () => {
  const exported = async (index: number, share: bigint) => {
    const g = await capturedPublicLifecycle();
    try {
      const wallet = await g.open();
      return await wallet.exportSigned(await wallet.prepare(g.client, { to: wallet.address(index), amount: g.amount / share, feePerMass: g.feePerMass }));
    } finally { await g.close(); }
  };
  const first = await exported(5, 4n), second = await exported(6, 5n);
  const f = await capturedPublicLifecycle({ managed: false });
  try {
    const wallet = await f.open();
    verify(f, first.wireHex); verify(f, second.wireHex);
    assert.throws(() => wallet.keepOpen([artifact(f, first), artifact(f, second)]), /another owner/);
    assert.equal(wallet.openTransfers().length, 0);
    const usable = await wallet.prepare(f.client, { to: wallet.address(7), amount: 1n, feePerMass: f.feePerMass });
    assert.equal(usable.inputs, 1);
    wallet.keepOpen([artifact(f, first)]);
    await assert.rejects(wallet.prepare(f.client, { to: wallet.address(7), amount: 1n, feePerMass: f.feePerMass }), /Not enough|not enough|insufficient|held/);
    assert.equal(wallet.openTransfers()[0]?.transactionId, first.transactionId);
  } finally { await f.close(); }
});

test("captured preparation spends the real input within the validity window the signed body carries", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open();
    assert.equal((await wallet.balance(f.client)).atoms, f.amount);
    const prepared = await wallet.prepare(f.client, { to: wallet.address(5), amount: f.amount / 2n, feePerMass: f.feePerMass, payload: "invoice 42" });
    assert.match(prepared.transactionId, /^[0-9a-f]{96}$/);
    assert.equal(prepared.inputs, 1);
    assert.ok(prepared.fee > 0n);
    assert.equal(prepared.amount + prepared.fee + prepared.change, f.amount);
    const limit = BigInt(f.entry.manifest.max_validity_cuts), window = VALIDITY_CUTS < limit ? VALIDITY_CUTS : limit;
    assert.equal(prepared.validUntil, BigInt(f.entry.manifest.finalized.height) + window);
    const signed = await wallet.exportSigned(prepared);
    assert.equal(verify(f, signed.wireHex), prepared.transactionId);
    const view = JSON.parse(f.wasm.inspectTransaction(bytes(signed.wireHex), f.wasm.validateManifest(JSON.stringify(f.entry.manifest)))) as
      { body: { valid_until_height: string | number } };
    assert.equal(BigInt(view.body.valid_until_height), prepared.validUntil);
  } finally { await f.close(); }
});

test("captured registered keys leave the public key out and pay less", { timeout: 60_000 }, async () => {
  const inline = await capturedPublicLifecycle(), referenced = await capturedPublicLifecycle();
  try {
    const head = referenced.entry.verified_head.finalized;
    referenced.routes["POST /v1/keys/registered"] = ({ body }) => json({ api_version: 1,
      admission_anchor: { height: head.height, cut_id: head.cut_id, work_ref: "b".repeat(96), state_root: head.state_root },
      registrations: (body as { addresses: string[] }).addresses.map((address) => ({ address, usable_at_admission_anchor: true })) });
    const first = await inline.open(), second = await referenced.open();
    const request = { amount: inline.amount / 2n, feePerMass: inline.feePerMass };
    const plain = await first.exportSigned(await first.prepare(inline.client, { ...request, to: first.address(5) }));
    const short = await second.exportSigned(await second.prepare(referenced.client, { ...request, to: second.address(5) }));
    assert.equal(verify(inline, plain.wireHex), plain.transactionId);
    assert.ok(short.wireHex.length < plain.wireHex.length - 3_000);
    assert.ok(short.fee < plain.fee);
  } finally { await inline.close(); await referenced.close(); }
});

test("captured explicit fees pass where the automatic estimate is above the fee ceiling", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open(), to = wallet.address(5), manifest = f.entry.manifest;
    f.routes["GET /v1/fees/estimate"] = () => json({ api_version: 1, finalized_height: manifest.finalized.height,
      max_transaction_mass: manifest.max_transaction_mass, minimum_fee_per_mass: manifest.minimum_fee_per_mass, pooled_mass: 0,
      suggestions: ["minimum", "normal", "priority"].map((priority) => ({ fee_per_mass: "100", mass_ahead: 0, priority })) });
    await assert.rejects(wallet.prepare(f.client, { to, amount: 1n }), { code: "fee-ceiling" });
    const explicit = await wallet.prepare(f.client, { to, amount: 1n, feePerMass: 100n });
    assert.ok(explicit.fee > 0n);
    assert.equal(explicit.amount + explicit.fee + explicit.change, f.amount);
  } finally { await f.close(); }
});

test("captured sweep sends the real input whole to one address and holds it", { timeout: 60_000 }, async () => {
  const f = await capturedPublicLifecycle();
  try {
    const wallet = await f.open();
    let posted = 0;
    f.routes["POST /v1/transactions"] = ({ body }) => {
      posted++;
      return json({ api_version: 1, transaction_id: verify(f, wire(body)), lifecycle: "processing" });
    };
    const [step, ...more] = await wallet.sweep(f.client, { to: wallet.address(5), feePerMass: f.feePerMass });
    assert.equal(more.length, 0);
    assert.equal(step?.inputs, 1);
    assert.equal((step?.amount ?? 0n) + (step?.fee ?? 0n), f.amount);
    assert.equal(step?.change, 0n);
    assert.equal(posted, 1);
    await assert.rejects(wallet.sweep(f.client, { to: wallet.address(5), feePerMass: f.feePerMass }), { code: "insufficient" });
    assert.equal(posted, 1);
  } finally { await f.close(); }
});
