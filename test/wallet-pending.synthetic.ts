import { managedWallet, managedProvider } from "./support/managed-wallet.ts";
import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient, parseTrai } from "../src/index.ts";
import { TenraiWalletError } from "../src/wallet/index.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";
import { MNEMONIC, accept, conflict, lost, manifest, node, nodeInfo, unconfirmedTransfer } from "./support/wallet.ts";

test("a sent transfer's inputs are not chosen again while it is pending", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  await accept(routes);
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const sent = await wallet.send(client, { to: wallet.address(5), amount: parseTrai("1") });
  assert.equal(sent.lifecycle, "processing");
  await assert.rejects(wallet.send(client, { to: wallet.address(5), amount: parseTrai("1") }), {
    code: "insufficient",
    message: /3 TRAI wait in a transfer of this wallet that is not final yet/,
  });
  wallet.close();
});

test("parallel sends take different outputs", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n, 300_000_000n] });
  await accept(routes);
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const [first, second] = await Promise.all([wallet.send(client, request), wallet.send(client, request)]);
  assert.notEqual(first.transactionId, second.transactionId);
  wallet.close();
});

test("a lost answer is settled by the transaction's status", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId } = await wallet.prepare(client, request);
  routes["POST /v1/transactions"] = lost;
  routes[`GET /v1/transactions/${transactionId}/status`] = () =>
    json({
      api_version: 1,
      transaction_id: transactionId,
      lifecycle: "processing",
      observed_work: null,
      registered_cut: null,
      finalized_cut: null,
      failure: null,
    });
  const sent = await wallet.send(client, request);
  assert.equal(sent.transactionId, transactionId);
  assert.equal(sent.lifecycle, "processing");
  await assert.rejects(wallet.send(client, request), { code: "insufficient" });
  wallet.close();
});

test("an unconfirmed transfer keeps its inputs and names its id", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId } = await wallet.prepare(client, request);
  routes["POST /v1/transactions"] = lost;
  routes[`GET /v1/transactions/${transactionId}/status`] = lost;
  await assert.rejects(wallet.send(client, request), (error: unknown) => {
    assert.ok(error instanceof TenraiWalletError);
    assert.equal(error.code, "unconfirmed");
    assert.equal(error.details["transactionId"], transactionId);
    assert.match(String(error.details["wireHex"]), /^(?:[0-9a-f]{2})+$/);
    const transfer = error.details["transfer"] as { transactionId: string; amount: bigint };
    assert.deepEqual([transfer.transactionId, transfer.amount], [transactionId, parseTrai("1")]);
    return true;
  });
  await assert.rejects(wallet.send(client, request), { code: "insufficient" });
  wallet.close();
});

test("an unconfirmed transfer goes out again, unchanged, until the node has it", async (t) => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId } = await wallet.prepare(client, request);
  const attempted: string[] = [];
  routes["POST /v1/transactions"] = ({ body }) => {
    attempted.push((body as { wire_hex: string }).wire_hex);
    return lost();
  };
  routes[`GET /v1/transactions/${transactionId}/status`] = lost;
  await assert.rejects(wallet.send(client, request), { code: "unconfirmed" });
  const [wireHex] = attempted as [string];

  const submitted: string[] = [];
  let busy = true;
  routes["GET /v1/node/info"] = () => json(nodeInfo());
  routes[`GET /v1/transactions/${transactionId}/status`] = () => apiError(404, "not_found", "the transaction is unknown to this node");
  routes["POST /v1/transactions"] = ({ body }) => {
    submitted.push((body as { wire_hex: string }).wire_hex);
    return busy
      ? apiError(503, "busy", "the node is busy; retry shortly")
      : json({ api_version: 1, transaction_id: transactionId, lifecycle: "processing" });
  };
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, []);

  const start = Date.now();
  t.mock.method(Date, "now", () => start + 30_000);
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, [wireHex]);
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, [wireHex]);

  busy = false;
  t.mock.method(Date, "now", () => start + 60_000);
  assert.deepEqual(await wallet.resend(client), [transactionId]);
  assert.deepEqual(submitted, [wireHex, wireHex]);
  assert.deepEqual(await wallet.resend(client), []);
  assert.equal(submitted.length, 2);
  wallet.close();
});

test("a forgotten transfer retries exact bytes while advisory final status only pauses it", async (t) => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  await accept(routes);
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const sent = await wallet.send(client, { to: wallet.address(5), amount: parseTrai("1") });
  const { transactionId, wireHex } = sent;

  const submitted: string[] = [];
  routes["GET /v1/node/info"] = () => json(nodeInfo());
  routes["POST /v1/transactions"] = ({ body }) => {
    submitted.push((body as { wire_hex: string }).wire_hex);
    return json({ api_version: 1, transaction_id: transactionId, lifecycle: "processing" });
  };
  const status = (lifecycle: string, height: number | null) => () =>
    json({
      api_version: 1,
      transaction_id: transactionId,
      lifecycle,
      observed_work: null,
      registered_cut: null,
      finalized_cut: height === null ? null : { height },
      failure: null,
    });
  const start = Date.now();
  const at = (seconds: number) => t.mock.method(Date, "now", () => start + seconds * 1_000);

  // The node has it: nothing goes out, and the wallet keeps watching.
  routes[`GET /v1/transactions/${transactionId}/status`] = status("processing", null);
  assert.deepEqual(await wallet.resend(client), []);
  at(30);
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, []);

  // The node restarted and forgot it: the same signed bytes go out.
  routes[`GET /v1/transactions/${transactionId}/status`] = () => apiError(404, "not_found", "the transaction is unknown");
  at(60);
  assert.deepEqual(await wallet.resend(client), [transactionId]);
  assert.deepEqual(submitted, [wireHex]);
  assert.deepEqual(await wallet.resend(client), []);
  assert.equal(submitted.length, 1);

  // Forgotten once more, then final: from there on it is left alone.
  at(90);
  assert.deepEqual(await wallet.resend(client), [transactionId]);
  assert.deepEqual(submitted, [wireHex, wireHex]);
  routes[`GET /v1/transactions/${transactionId}/status`] = status("finalized", 9);
  at(120);
  assert.deepEqual(await wallet.resend(client), []);
  routes[`GET /v1/transactions/${transactionId}/status`] = () => apiError(404, "not_found", "the transaction is unknown");
  at(150);
  assert.deepEqual(await wallet.resend(client), []);
  assert.equal(submitted.length, 2);
  assert.equal(wallet.openTransfers()[0]?.transactionId, transactionId);
  assert.equal(wallet.openTransfers()[0]?.resendPaused, true, "advisory final status cannot release its original monetary hold");
  wallet.close();
});

test("what is on its way survives a restart of the program", async (t) => {
  const provider = managedProvider();
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet", privateStore: () => provider });
  const routes = node(wallet, { coins: [300_000_000n] });
  await accept(routes);
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId, wireHex } = await wallet.send(client, request);
  const kept = wallet.openTransfers();
  assert.deepEqual(kept.map((open) => open.transactionId), [transactionId]);
  await wallet.close();

  const again = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet", privateStore: () => provider });
  assert.deepEqual(again.openTransfers(), kept, "the same sealed durable backend restores the original artifact");
  await assert.rejects(again.send(client, request), { code: "insufficient" });
  const submitted: string[] = [];
  routes["GET /v1/node/info"] = () => json(nodeInfo());
  routes[`GET /v1/transactions/${transactionId}/status`] = () => apiError(404, "not_found", "the transaction is unknown");
  routes["POST /v1/transactions"] = ({ body }) => {
    submitted.push((body as { wire_hex: string }).wire_hex);
    return json({ api_version: 1, transaction_id: transactionId, lifecycle: "processing" });
  };
  const start = Date.now();
  t.mock.method(Date, "now", () => start + 30_000);
  assert.deepEqual(await again.resend(client), [transactionId]);
  assert.deepEqual(submitted, [wireHex]);
  again.close();
});

test("a transfer the node knows is not sent again", async (t) => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, client, transactionId, submitted, at, unknown } = await unconfirmedTransfer(wallet);
  routes["GET /v1/node/info"] = at(manifest.finalized.height);
  routes[`GET /v1/transactions/${transactionId}/status`] = () =>
    json({
      api_version: 1,
      transaction_id: transactionId,
      lifecycle: "processing",
      observed_work: null,
      registered_cut: null,
      finalized_cut: null,
      failure: null,
    });
  const start = Date.now();
  t.mock.method(Date, "now", () => start + 30_000);
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, []);

  routes[`GET /v1/transactions/${transactionId}/status`] = () =>
    json({
      api_version: 1,
      transaction_id: transactionId,
      lifecycle: "finalized",
      observed_work: null,
      registered_cut: null,
      finalized_cut: { height: 9 },
      failure: null,
    });
  t.mock.method(Date, "now", () => start + 60_000);
  assert.deepEqual(await wallet.resend(client), []);

  // A final one is left alone, whatever a node that lost its history answers.
  routes[`GET /v1/transactions/${transactionId}/status`] = unknown;
  t.mock.method(Date, "now", () => start + 90_000);
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, []);
  wallet.close();
});

test("a reported expiry pauses resends while retaining the exact original transfer", async (t) => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, client, transactionId, submitted, at, unknown } = await unconfirmedTransfer(wallet);
  const before = wallet.openTransfers()[0];
  routes["GET /v1/node/info"] = at(manifest.finalized.height + 1_800);
  routes[`GET /v1/transactions/${transactionId}/status`] = unknown;
  const start = Date.now();
  t.mock.method(Date, "now", () => start + 30_000);
  assert.deepEqual(await wallet.resend(client), []);

  routes["GET /v1/node/info"] = at(manifest.finalized.height);
  t.mock.method(Date, "now", () => start + 60_000);
  assert.deepEqual(await wallet.resend(client), []);
  assert.deepEqual(submitted, []);
  assert.equal(wallet.openTransfers()[0]?.wireHex, before?.wireHex);
  assert.equal(wallet.openTransfers()[0]?.needsReview, true);
  wallet.close();
});

test("a node that reports the input of an unconfirmed transfer gone cannot drop it: the original goes out again unchanged", async (t) => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, client, transactionId, submitted, at, unknown } = await unconfirmedTransfer(wallet);
  const original = wallet.openTransfers()[0]?.wireHex;
  assert.ok(original);
  routes["GET /v1/node/info"] = at(manifest.finalized.height);
  routes[`GET /v1/transactions/${transactionId}/status`] = unknown;
  const empty = ({ body }: { body: unknown }) =>
    json({
      api_version: 1,
      indexed_height: 101,
      balances: (body as { addresses: string[] }).addresses.map((address) => ({ address, balance: "0", utxos: 0 })),
    });
  routes["POST /v1/address/balances"] = empty;
  routes["POST /v1/address/utxos"] = ({ body }) =>
    json({
      api_version: 1,
      indexed_height: 101,
      addresses: (body as { addresses: string[] }).addresses.map((address) => ({ address, utxos: [], truncated: false })),
    });
  await assert.rejects(wallet.send(client, { to: wallet.address(5), amount: parseTrai("1") }), { code: "insufficient" });

  const start = Date.now();
  t.mock.method(Date, "now", () => start + 60_000);
  assert.deepEqual(await wallet.resend(client), [transactionId]);
  assert.deepEqual(submitted, [{ api_version: 1, wire_hex: original }]);
  assert.equal(wallet.openTransfers()[0]?.transactionId, transactionId, "only a certified outcome closes it");
  wallet.close();
});

test("a refused transfer retains its original frame and inputs for review", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  routes["POST /v1/transactions"] = () => apiError(400, "invalid_request", "the transaction was rejected");
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  await assert.rejects(wallet.send(client, request), { code: "unconfirmed" });
  assert.equal(wallet.openTransfers().length, 1);
  await assert.rejects(wallet.prepare(client, request), { code: "insufficient" });
  wallet.close();
});

test("a later pooled-input refusal cannot discard the original transfer", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  routes["POST /v1/transactions"] = () => conflict("input_pooled");
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  await assert.rejects(wallet.send(client, request), { code: "unconfirmed" });
  assert.equal(wallet.openTransfers().length, 1);
  await assert.rejects(wallet.prepare(client, request), { code: "insufficient" });
  wallet.close();
});

test("a lost answer the node does not know yet leaves the transfer unconfirmed", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId } = await wallet.prepare(client, request);
  routes["POST /v1/transactions"] = lost;
  routes[`GET /v1/transactions/${transactionId}/status`] = () =>
    apiError(404, "not_found", "the transaction is unknown to this node");
  await assert.rejects(wallet.send(client, request), { code: "unconfirmed" });
  await assert.rejects(wallet.send(client, request), { code: "insufficient" });
  wallet.close();
});

test("a transfer the node already holds counts as sent", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId } = await wallet.prepare(client, request);
  routes["POST /v1/transactions"] = () => conflict("already_pooled");
  routes[`GET /v1/transactions/${transactionId}/status`] = () =>
    json({
      api_version: 1,
      transaction_id: transactionId,
      lifecycle: "processing",
      observed_work: null,
      registered_cut: null,
      finalized_cut: null,
      failure: null,
    });
  const sent = await wallet.send(client, request);
  assert.equal(sent.transactionId, transactionId);
  assert.equal(sent.lifecycle, "processing");
  wallet.close();
});


test("HTTP retry refusal and later 404 retain original public bytes/holds across export and restore", async (t) => {
  const provider = managedProvider();
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet", privateStore: () => provider });
  const routes = node(wallet, { coins: [300_000_000n] });
  let posts = 0;
  const sent: string[] = [];
  routes["POST /v1/transactions"] = ({ body }) => {
    posts += 1; sent.push((body as { wire_hex: string }).wire_hex);
    return posts === 1 ? apiError(503, "unavailable", "ACK lost") : conflict("input_missing");
  };
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 1, requestsPerSecond: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const prepared = await wallet.prepare(client, request);
  routes[`GET /v1/transactions/${prepared.transactionId}/status`] = () => apiError(404, "not_found", "unknown");
  await assert.rejects(wallet.submit(client, prepared), { code: "unconfirmed" });
  const kept = wallet.openTransfers();
  assert.equal(kept.length, 1); assert.ok(sent.length > 0); assert.equal(kept[0]?.wireHex, sent[0]);
  assert.equal(kept[0]?.needsReview, true); assert.ok(sent.every((wire) => wire === sent[0]));
  await assert.rejects(wallet.prepare(client, request), { code: "insufficient" });
  await wallet.close();
  const restored = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet", privateStore: () => provider });
  assert.deepEqual(restored.openTransfers(), kept, "the same sealed durable backend restores the uncertain original");
  routes["GET /v1/node/info"] = () => json(nodeInfo());
  const now = Date.now(); t.mock.method(Date, "now", () => now + 30_000);
  await restored.resend(client);
  assert.equal(restored.openTransfers()[0]?.wireHex, sent[0]);
  assert.ok(sent.every((wire) => wire === sent[0]));
  await assert.rejects(restored.prepare(client, request), { code: "insufficient" });
  await restored.close();
});

test("a split pays exactly the amount to this wallet, keeps the change public and is open until it settles", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  await accept(routes);
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const amount = parseTrai("1.0003");
  const split = await wallet.prepareSplit(client, amount);
  assert.equal(split.address, wallet.address());
  assert.equal(split.transactionId, split.prepared.transactionId);
  assert.equal(split.prepared.amount, amount);
  assert.ok(split.prepared.change > 0n, "the rest comes back public");
  assert.equal(split.prepared.amount + split.prepared.change + split.feeAtoms, 300_000_000n, "only the fee leaves the wallet");
  assert.equal(wallet.transferOpen(split.transactionId), false, "nothing is sent before the review");
  const sent = await wallet.submit(client, split.prepared);
  assert.equal(sent.transactionId, split.transactionId);
  assert.equal(wallet.transferOpen(split.transactionId), true);
  await assert.rejects(wallet.prepareSplit(client, 0n), { code: "invalid" });
  wallet.close();
});
