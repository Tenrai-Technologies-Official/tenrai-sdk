import { managedWallet } from "./support/managed-wallet.ts";
import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient, parseTrai } from "../src/index.ts";
import { Wallet, isRequestPayload, parsePaymentRequest, paymentRequest } from "../src/wallet/index.ts";
import { apiError, json, routedFetch, type Handler } from "./support/fetch.ts";
import { cut } from "./support/node.ts";
import { MNEMONIC, accept, conflict, direct, node, scanNode } from "./support/wallet.ts";

test("a prepared transfer is sent as prepared and holds its inputs", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n] });
  await accept(routes);
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const first = await wallet.prepare(client, request);
  const second = await wallet.prepare(client, request);

  const sent = await wallet.submit(client, first);
  assert.equal(sent.transactionId, first.transactionId);
  assert.equal(sent.lifecycle, "processing");
  await assert.rejects(wallet.submit(client, second), { code: "rejected" });
  await assert.rejects(wallet.prepare(client, request), { code: "insufficient" });
  await assert.rejects(wallet.submit(client, first), { code: "invalid" });
  await assert.rejects(wallet.submit(client, { ...second }), { code: "invalid" });
  wallet.close();
});

test("activity groups the history of every used address by transaction", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const owner = wallet.address(0);
  const change = wallet.address(0, "change");
  const [paid, sent, reward] = ["a", "b", "c"].map((digit) => digit.repeat(96)) as [string, string, string];
  const event = (height: number, kind: string, [id, index]: [string, number], amount: bigint, spender: string | null = null, source = "regular") => ({
    finalized_height: height,
    kind,
    outpoint: { transaction_id: id, output_index: index },
    amount: amount.toString(),
    source,
    transaction_id: spender,
  });
  const histories: Record<string, unknown[]> = {
    [owner]: [
      event(14, "received", [reward, 0], 50_000_000n, null, "work_reward"),
      event(12, "spent", [paid, 0], 500_000_000n, sent),
      event(10, "received", [paid, 0], 500_000_000n),
    ],
    [change]: [event(12, "received", [sent, 1], 100_000_000n), event(12, "received", [sent, 1], 100_000_000n)],
  };
  const asked = (body: unknown) => (body as { addresses: string[] }).addresses;
  const routes: Record<string, Handler> = {
    "POST /v1/address/changes": ({ body }) =>
      json({
        api_version: 1,
        after_height: 0,
        indexed_height: 14,
        changes: asked(body)
          .filter((address) => address in histories)
          .map((address) => ({ address, finalized_height: 12, received: [], spent: [], balance: "0", utxos: 0 })),
        resync: [],
      }),
    "POST /v1/address/balances": ({ body }) =>
      json({ api_version: 1, indexed_height: 14, balances: asked(body).map((address) => ({ address, balance: "0", utxos: 0 })) }),
  };
  for (const [address, events] of Object.entries(histories)) {
    routes[`GET /v1/address/${address}/history`] = () =>
      json({ api_version: 1, address, indexed_height: 14, history_from:0, events, next_cursor: null });
  }
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });

  assert.deepEqual(await wallet.activity(client), [
    { transactionId: reward, height: 14, received: 50_000_000n, spent: 0n, sources: ["work_reward"] },
    { transactionId: sent, height: 12, received: 100_000_000n, spent: 500_000_000n, sources: ["regular"] },
    { transactionId: paid, height: 10, received: 500_000_000n, spent: 0n, sources: ["regular"] },
  ]);
  assert.deepEqual(
    (await wallet.activity(client, { limit: 2 })).map((entry) => entry.transactionId),
    [reward, sent],
  );
  await assert.rejects(wallet.activity(client, { limit: 0 }), { code: "invalid" });
  wallet.close();
});

test("an activity limit counts whole transactions, not history events", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const owner = wallet.address(0);
  const second = wallet.address(1);
  const [sweep, payment, older, oldest, funding] = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(96)) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const event = (height: number, kind: string, [id, index]: [string, number], amount: bigint, spender: string | null = null) => ({
    finalized_height: height,
    kind,
    outpoint: { transaction_id: id, output_index: index },
    amount: amount.toString(),
    source: "regular",
    transaction_id: spender,
  });
  const histories: Record<string, unknown[]> = {
    [owner]: [
      event(10, "spent", [funding, 0], 100n, sweep),
      event(10, "spent", [funding, 1], 100n, sweep),
      event(10, "spent", [funding, 2], 100n, sweep),
      event(9, "spent", [funding, 3], 800n, payment),
      event(9, "received", [payment, 1], 300n),
      event(8, "received", [older, 0], 50n),
    ],
    [second]: [event(4, "received", [oldest, 0], 70n)],
  };
  const asked = (body: unknown) => (body as { addresses: string[] }).addresses;
  const routes: Record<string, Handler> = {
    "POST /v1/address/changes": ({ body }) =>
      json({
        api_version: 1,
        after_height: 0,
        indexed_height: 10,
        changes: asked(body)
          .filter((address) => address in histories)
          .map((address) => ({ address, finalized_height: 4, received: [], spent: [], balance: "0", utxos: 0 })),
        resync: [],
      }),
    "POST /v1/address/balances": ({ body }) =>
      json({ api_version: 1, indexed_height: 10, balances: asked(body).map((address) => ({ address, balance: "0", utxos: 0 })) }),
  };
  for (const [address, events] of Object.entries(histories)) {
    routes[`GET /v1/address/${address}/history`] = () =>
      json({ api_version: 1, address, indexed_height: 10, history_from:0, events, next_cursor: null });
  }
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });

  const two = await wallet.activity(client, { limit: 2 });
  assert.deepEqual(
    two.map((entry) => [entry.transactionId, entry.received - entry.spent]),
    [
      [sweep, -300n],
      [payment, -500n],
    ],
  );
  wallet.close();
});

test("a server without the key registry route still gets a valid transfer", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet);
  routes["POST /v1/keys/registered"] = () => apiError(404, "not_found", "no such route");
  const transfer = await wallet.prepare(new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 }), {
    to: wallet.address(5),
    amount: 1n,
  });
  assert.match(transfer.transactionId, /^[0-9a-f]{96}$/);
  wallet.close();
});

test("the first scan looks 100 addresses past the last used one, later ones 20 past the highest found", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, asked } = scanNode([wallet.address(60)]);
  const { fetch } = routedFetch(routes);
  const client = new TenraiClient({ fetch, retries: 0 });
  assert.equal(wallet.usedAddresses, undefined);
  const balance = await wallet.balance(client);
  assert.equal(balance.atoms, 1000n);
  assert.deepEqual(wallet.usedAddresses, { receive: 60, change: -1 });
  assert.ok(asked.has(wallet.address(160)) && !asked.has(wallet.address(161)));

  asked.clear();
  assert.equal((await wallet.balance(client)).atoms, 1000n);
  assert.ok(asked.has(wallet.address(80)) && !asked.has(wallet.address(81)));
  wallet.close();
});

test("a later session hands back the used indices and a rescan finds coins far past them", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, asked } = scanNode([wallet.address(60), wallet.address(700, "change")]);
  const { fetch } = routedFetch(routes);
  const client = new TenraiClient({ fetch, retries: 0 });
  wallet.rememberUsed({ receive: 60, change: -1 });
  assert.equal((await wallet.balance(client)).atoms, 1000n);
  assert.ok(!asked.has(wallet.address(81)));

  assert.deepEqual(await wallet.rescan(client), { receive: 60, change: 700 });
  assert.equal((await wallet.balance(client)).atoms, 2000n);
  await assert.rejects(wallet.rescan(client, { depth: 0 }), { code: "invalid" });
  await assert.rejects(wallet.rescan(client, { depth: 10_001 }), { code: "invalid" });
  assert.throws(() => wallet.rememberUsed({ receive: -2, change: 0 }), { code: "invalid" });
  wallet.close();
});

test("new addresses follow every used and handed-out one, and scans keep looking 20 past the last", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const used = [wallet.address(3)];
  const { routes, asked } = scanNode(used);
  const { fetch } = routedFetch(routes);
  const client = new TenraiClient({ fetch, retries: 0 });
  assert.throws(() => wallet.newAddress(), { code: "invalid" });
  await wallet.balance(client);
  assert.equal(wallet.lastIssued, 0);
  assert.deepEqual(wallet.newAddress(), { index: 4, address: wallet.address(4) });
  assert.equal(wallet.newAddress().index, 5);
  assert.equal(wallet.lastIssued, 5);
  const { wallet: stranger } = await Wallet.generate({ publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  assert.ok(wallet.owns(wallet.address(5)) && wallet.owns(wallet.address(20, "change")));
  assert.ok(!wallet.owns(stranger.address(0)));
  assert.deepEqual(wallet.pathOf(wallet.address(20, "change")), { branch: "change", index: 20 });
  assert.deepEqual(wallet.pathOf(wallet.address(0)), { branch: "receive", index: 0 });
  assert.equal(wallet.pathOf(stranger.address(0)), undefined);
  stranger.close();

  asked.clear();
  used.push(wallet.address(1), wallet.address(0, "change"));
  assert.equal((await wallet.balance(client)).atoms, 3000n);
  for (let index = 0; index <= 25; index += 1) {
    assert.ok(asked.has(wallet.address(index)), `receive ${index} is checked`);
  }
  assert.ok(!asked.has(wallet.address(26)));

  const later = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  later.rememberUsed({ receive: 3, change: -1 });
  later.rememberIssued(5);
  assert.equal(later.newAddress().index, 6);
  assert.throws(() => later.rememberIssued(-1), { code: "invalid" });
  wallet.close();
  later.close();
});

test("a payment request adds an amount and a safe payload to the protocol's payment URI and reads back", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const address = wallet.address(0);
  const uri = await paymentRequest(address, "testnet", 150_000_000n);
  assert.equal(uri, `trai-test:${address}?amount=1.5`);
  assert.deepEqual(await parsePaymentRequest(` ${uri} `, "testnet"), { address, amount: 150_000_000n, payload: null });
  assert.equal(await paymentRequest(address, "testnet"), `trai-test:${address}`);
  assert.deepEqual(await parsePaymentRequest(address, "testnet"), { address, amount: null, payload: null });
  assert.deepEqual(await parsePaymentRequest(`trai-test:${address}`, "testnet100"), { address, amount: null, payload: null });

  const invoice = await paymentRequest(address, "testnet", 150_000_000n, "Rechnung #42 (März)");
  assert.equal(invoice, `trai-test:${address}?amount=1.5&payload=Rechnung%20%2342%20(M%C3%A4rz)`);
  assert.deepEqual(await parsePaymentRequest(invoice, "testnet"), { address, amount: 150_000_000n, payload: "Rechnung #42 (März)" });
  assert.deepEqual(await parsePaymentRequest(`trai-test:${address}?payload=Spende+Oktober`, "testnet"), { address, amount: null, payload: "Spende Oktober" });
  assert.equal(isRequestPayload("Order A-17/3, 50% @ shop & co."), true);
  for (const bad of [
    `${address}?amount=1`,
    `${uri}&label=shop`,
    `trai-test:${address}?amount=0`,
    `trai-test:${address}?amount=1&amount=2`,
    `trai-test:${address}?amount=1.123456789`,
    `trai:${address}?amount=1`,
    `trai-test:${address}?`,
    `trai-test:${address}?payload=`,
    `trai-test:${address}?payload=a&payload=b`,
    `trai-test:${address}?payload=%20padded`,
    `trai-test:${address}?payload=%3Cscript%3Ealert(1)%3C%2Fscript%3E`,
    `trai-test:${address}?payload=say%20%22hi%22`,
    `trai-test:${address}?payload=bell%07`,
    `trai-test:${address}?payload=two%0Alines`,
    `trai-test:${address}?payload=abc%E2%80%AEevil`,
    `trai-test:${address}?payload=zero%E2%80%8Bwidth`,
    `trai-test:${address}?payload=${"a".repeat(129)}`,
  ]) {
    await assert.rejects(parsePaymentRequest(bad, "testnet"), { code: "invalid" }, bad);
  }
  await assert.rejects(paymentRequest(address, "mainnet"), { code: "invalid" });
  await assert.rejects(paymentRequest(address, "testnet", 1n, "<b>"), { code: "invalid" });
  await assert.rejects(paymentRequest(address, "testnet", 1n, " Invoice"), { code: "invalid" });
  wallet.close();
});
