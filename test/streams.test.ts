import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type CutFinalizedEvent, type EventResync, TenraiClient } from "../src/index.ts";
import { FakeNode, cut, send, waitFor } from "./support/node.ts";

const fast = { minDelayMillis: 10, maxDelayMillis: 40 };
let node: FakeNode;
let client: TenraiClient;

before(async () => {
  node = await FakeNode.start();
  client = new TenraiClient({ url: node.url, reconnect: fast, retries: 0 });
});

after(async () => {
  await node.close();
});

function finalized(height: number): CutFinalizedEvent {
  return { api_version: 1, cut: cut(height), registered_work: 1, executed_work: 1, rewards: [], stake_rewards: null, stake_payouts: [] };
}

test("the event stream resumes by height after a lost connection", async () => {
  const start = node.peers.length;
  const stream = client.events();
  const heights: number[] = [];
  stream.on("cut", (event) => heights.push(event.cut.height));

  const first = await node.peer(start);
  assert.equal(first.protocol, "tenrai.node-events.v1");
  assert.equal(first.url.searchParams.get("after_height"), null);
  send(first, "checkpoint", { api_version: 1, finalized: cut(5) });
  send(first, "cut_finalized", finalized(6));
  send(first, "cut_finalized", finalized(7));
  await waitFor(() => heights.length === 2);
  first.socket.terminate();

  const second = await node.peer(start + 1);
  assert.equal(second.url.searchParams.get("after_height"), "7");
  send(second, "checkpoint", { api_version: 1, finalized: cut(9) });
  for (const height of [7, 8, 9, 10]) {
    send(second, "cut_finalized", finalized(height));
  }
  await waitFor(() => heights.length === 5);
  assert.deepEqual(heights, [6, 7, 8, 9, 10]);
  assert.equal(stream.lastHeight, 10);
  stream.close();
});

test("a gap makes the stream reconnect from the last cut it delivered", async () => {
  const start = node.peers.length;
  const stream = client.events({ afterHeight: 20 });
  const errors: Error[] = [];
  stream.on("error", (error) => errors.push(error));
  const first = await node.peer(start);
  assert.equal(first.url.searchParams.get("after_height"), "20");
  send(first, "checkpoint", { api_version: 1, finalized: cut(30) });
  send(first, "cut_finalized", finalized(21));
  send(first, "cut_finalized", finalized(23));
  const second = await node.peer(start + 1);
  assert.equal(second.url.searchParams.get("after_height"), "21");
  assert.match(String(errors[0]?.message), /skipped from height 21 to 23/);
  stream.close();
});

test("lost history is reported once and the stream goes on from the node's head", async () => {
  const start = node.peers.length;
  const stream = client.events({ afterHeight: 2 });
  const resyncs: EventResync[] = [];
  const heights: number[] = [];
  stream.on("resync", (resync) => resyncs.push(resync));
  stream.on("cut", (event) => heights.push(event.cut.height));

  const first = await node.peer(start);
  send(first, "checkpoint", { api_version: 1, finalized: cut(50) });
  send(first, "resync_required", { api_version: 1, reason: "history_unavailable" });
  first.socket.close(1000);

  const second = await node.peer(start + 1);
  assert.equal(second.url.searchParams.get("after_height"), "50");
  send(second, "checkpoint", { api_version: 1, finalized: cut(50) });
  send(second, "cut_finalized", finalized(51));
  await waitFor(() => heights.length === 1);
  assert.deepEqual(resyncs, [{ reason: "history_unavailable", finalized: cut(50) }]);
  assert.deepEqual(heights, [51]);
  stream.close();
});
