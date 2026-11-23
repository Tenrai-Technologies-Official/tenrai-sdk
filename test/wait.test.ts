import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { TenraiClient, type TransactionStatus } from "../src/index.ts";
import { FakeNode, type Peer, cut, send, waitFor } from "./support/node.ts";

const ID = "ab".repeat(48);
const OTHER = "cd".repeat(48);
const fast = { minDelayMillis: 10, maxDelayMillis: 40 };
let node: FakeNode;

before(async () => {
  node = await FakeNode.start();
});

after(async () => {
  await node.close();
});

function status(lifecycle: TransactionStatus["lifecycle"], id = ID): TransactionStatus {
  return {
    api_version: 1,
    transaction_id: id,
    lifecycle,
    observed_work: lifecycle === "processing" ? null : { block_id: id },
    registered_cut: lifecycle === "registered" || lifecycle === "finalized" ? cut(4) : null,
    finalized_cut: lifecycle === "finalized" ? cut(5) : null,
    failure: null,
  };
}

function client(): TenraiClient {
  return new TenraiClient({ url: node.url, reconnect: fast, retries: 0, target: "node" });
}

type Frame = { type: string; data: { id: number; topic?: string; transaction_id?: string } };

const frames = (peer: Peer) => peer.received as Frame[];

function answer(peer: Peer, index: number, subscription: number): void {
  const frame = frames(peer)[index];
  send(peer, "subscribed", { id: frame?.data.id, subscription, topic: frame?.data.topic });
}

function notify(peer: Peer, subscription: number, data: TransactionStatus): void {
  send(peer, "notification", { subscription, event: { type: "transaction_status", data } });
}

test("waitForFinal follows the shared socket until the node calls it final", async () => {
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("processing") }));
  const start = node.peers.length;
  const final = client().transactions.waitForFinal(ID, { timeoutMillis: 3_000 });
  const peer = await node.peer(start);
  assert.equal(peer.url.pathname, "/v1/ws");
  await waitFor(() => peer.received.length === 1);
  assert.equal(frames(peer)[0]?.data.transaction_id, ID);
  answer(peer, 0, 1);
  notify(peer, 1, status("receiving"));
  notify(peer, 1, status("registered"));
  notify(peer, 1, status("finalized"));
  const result = await final;
  assert.equal(result.lifecycle, "finalized");
  assert.equal(result.finalized_cut?.height, 5);
  await waitFor(() => peer.socket.readyState === peer.socket.CLOSED);
});

test("waits of one client share a socket", async () => {
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("processing") }));
  node.routes.set(`/v1/transactions/${OTHER}/status`, () => ({ status: 200, body: status("processing", OTHER) }));
  const start = node.peers.length;
  const tenrai = client();
  const first = tenrai.transactions.waitForFinal(ID, { timeoutMillis: 3_000 });
  const second = tenrai.transactions.waitForFinal(OTHER, { timeoutMillis: 3_000 });
  const peer = await node.peer(start);
  await waitFor(() => peer.received.length === 2);
  const subscriptionOf = (id: string) => frames(peer).findIndex((frame) => frame.data.transaction_id === id) + 1;
  answer(peer, 0, 1);
  answer(peer, 1, 2);
  notify(peer, subscriptionOf(ID), status("finalized"));
  notify(peer, subscriptionOf(OTHER), status("finalized", OTHER));
  assert.deepEqual([(await first).transaction_id, (await second).transaction_id], [ID, OTHER]);
  assert.equal(node.peers.length, start + 1);
});

test("waitForFinal answers at once when the status is already final", async () => {
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("finalized") }));
  const start = node.peers.length;
  assert.equal((await client().transactions.waitForFinal(ID)).lifecycle, "finalized");
  assert.equal(node.peers.length, start);
});

test("a wait sends the signed bytes again while the node does not know the transaction", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const wire = "cd".repeat(64);
  let known = true;
  let sent = 0;
  const unknown = { api_version: 1, code: "not_found", message: "the transaction is unknown to this node" };
  node.routes.set(`/v1/transactions/${ID}/status`, () =>
    known ? { status: 200, body: status("processing") } : { status: 404, body: unknown },
  );
  node.routes.set("/v1/transactions", () => {
    sent += 1;
    known = true;
    return { status: 200, body: { api_version: 1, transaction_id: ID, lifecycle: "processing" } };
  });
  const start = node.peers.length;
  const final = client().transactions.waitForFinal(ID, { wireHex: wire, timeoutMillis: 5_000 });
  const peer = await node.peer(start);
  await waitFor(() => peer.received.length === 1);
  answer(peer, 0, 1);

  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sent, 0, "the node knows it");

  known = false;
  t.mock.timers.tick(30_000);
  await waitFor(() => sent === 1);

  notify(peer, 1, status("finalized"));
  assert.equal((await final).lifecycle, "finalized");
  known = false;
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sent, 1, "a final one is left alone");
  node.routes.delete("/v1/transactions");
});

test("a transaction the chain passed without executing it ends as expired", async () => {
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("processing") }));
  node.routes.set("/v1/transactions/status", () => ({
    status: 200,
    body: { api_version: 1, statuses: [status("processing")], unknown: [] },
  }));
  node.routes.set("/v1/chain/head", () => ({ status: 200, body: { ...cut(10), chain_id: ID, params_hash: ID } }));
  const tenrai = client();
  const result = await tenrai.transactions.waitForFinal(ID, { validUntil: 5n, timeoutMillis: 3_000 });
  assert.equal(result.lifecycle, "failed");
  assert.equal(result.failure, "expired");
  assert.equal(result.finalized_cut, null);
  const again = await tenrai.transactions.waitForFinal(ID, { validUntil: 5, timeoutMillis: 3_000 });
  assert.equal(again.failure, "expired");
});

test("a transaction the server never saw ends as expired once the chain passed its bound", async () => {
  const unknown = { api_version: 1, code: "not_found", message: "the transaction is unknown to this node", retry_after_millis: null };
  node.routes.set(`/v1/transactions/${OTHER}/status`, () => ({ status: 404, body: unknown }));
  node.routes.set("/v1/transactions/status", () => ({ status: 200, body: { api_version: 1, statuses: [], unknown: [OTHER] } }));
  node.routes.set("/v1/chain/head", () => ({ status: 200, body: { ...cut(10), chain_id: ID, params_hash: ID } }));
  const result = await client().transactions.waitForFinal(OTHER, { validUntil: 5, timeoutMillis: 3_000 });
  assert.equal(result.lifecycle, "failed");
  assert.equal(result.failure, "expired");
  await assert.rejects(client().transactions.waitForFinal(OTHER, { timeoutMillis: 3_000 }), { name: "TenraiApiError", status: 404 });
});

test("a transaction finalized in its last valid cut is final, not expired", async () => {
  let reads = 0;
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("registered") }));
  node.routes.set("/v1/transactions/status", () => {
    reads += 1;
    return {
      status: 200,
      body: { api_version: 1, statuses: [status(reads === 1 ? "registered" : "finalized")], unknown: [] },
    };
  });
  node.routes.set("/v1/chain/head", () => ({ status: 200, body: { ...cut(6), chain_id: ID, params_hash: ID } }));
  const result = await client().transactions.waitForFinal(ID, { validUntil: 5, timeoutMillis: 3_000 });
  assert.equal(result.lifecycle, "finalized");
  assert.ok(reads >= 2);
});

test("without WebSocket, waits poll the batched status route", async () => {
  let reads = 0;
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("processing") }));
  node.routes.set("/v1/transactions/status", () => {
    reads += 1;
    return {
      status: 200,
      body: { api_version: 1, statuses: [status(reads < 3 ? "processing" : "finalized")], unknown: [] },
    };
  });
  const global = globalThis as { WebSocket?: unknown };
  const saved = global.WebSocket;
  global.WebSocket = undefined;
  try {
    const start = node.peers.length;
    const result = await client().transactions.waitForFinal(ID, { pollMillis: 20, timeoutMillis: 3_000 });
    assert.equal(result.lifecycle, "finalized");
    assert.equal(node.peers.length, start);
  } finally {
    global.WebSocket = saved;
  }
});

test("waitForFinal gives up after its timeout", async () => {
  node.routes.set(`/v1/transactions/${ID}/status`, () => ({ status: 200, body: status("processing") }));
  await assert.rejects(client().transactions.waitForFinal(ID, { timeoutMillis: 100 }), { name: "TenraiTimeoutError" });
});
