import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { type LiveSocket, type LiveSocketOptions, TenraiApiError, TenraiClient, TenraiNetworkError, TenraiTimeoutError, type TopicEvents } from "../src/index.ts";
import { Connection, type WebSocketConstructor } from "../src/sockets/socket.ts";
import { FakeNode, type Peer, cut, send, waitFor } from "./support/node.ts";

const ID = "ab".repeat(48);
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

type Frame = { type: string; data: { id: number; topic?: string; subscription?: number; addresses?: string[] } };

const frames = (peer: Peer) => peer.received as Frame[];

const summary = (height: number) => ({
  type: "cut_finalized",
  data: { cut: cut(height), registered_blocks: 1, executed_blocks: 1, rewards: null, stake_rewards: null, finalized_at_millis: null },
});

function opened(live: LiveSocket): Promise<void> {
  return new Promise((resolve) => live.on("open", () => resolve()));
}

function requestDeadlines(t: TestContext) {
  const millis = 47_000;
  const scheduled: Array<() => void> = [];
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const timer = original(callback, delay, ...args);
    if (delay === millis) {
      scheduled.push(() => { clearTimeout(timer); callback(...args); });
    }
    return timer;
  });
  return {
    options: { requestTimeoutMillis: millis, framesPerSecond: 1_000 },
    get count() { return scheduled.length; },
    expire(index: number) { const callback = scheduled[index]; assert.ok(callback); callback(); },
  };
}

async function pongBarrier(live: LiveSocket, peer: Peer): Promise<void> {
  const before = peer.received.length;
  const answer = live.ping();
  await waitFor(() => frames(peer).slice(before).some((frame) => frame.type === "ping"));
  const ping = frames(peer).slice(before).find((frame) => frame.type === "ping");
  send(peer, "pong", { id: ping?.data.id });
  await answer;
}

test("live subscriptions come back after a reconnect and ask for a resync", async () => {
  const start = node.peers.length;
  const live = client.live();
  const cuts: number[] = [];
  const resyncs: string[] = [];
  live.subscribe({
    topic: "cuts",
    onEvent: (event: TopicEvents["cuts"]) => cuts.push(event.data.cut.height),
    onResync: (reason) => resyncs.push(reason),
  });

  const first = await node.peer(start);
  assert.equal(first.protocol, "tenrai.node-api.v1");
  await waitFor(() => first.received.length === 1);
  const subscribe = first.received[0] as { type: string; data: { id: number; topic: string } };
  assert.equal(subscribe.type, "subscribe");
  assert.equal(subscribe.data.topic, "cuts");
  send(first, "subscribed", { id: subscribe.data.id, subscription: 1, topic: "cuts" });
  send(first, "notification", { subscription: 1, event: summary(3) });
  await waitFor(() => cuts.length === 1);
  first.socket.terminate();

  const second = await node.peer(start + 1);
  await waitFor(() => second.received.length === 1);
  const again = second.received[0] as { data: { id: number } };
  send(second, "subscribed", { id: again.data.id, subscription: 9, topic: "cuts" });
  await waitFor(() => resyncs.length === 1);
  send(second, "notification", { subscription: 9, event: summary(4) });
  await waitFor(() => cuts.length === 2);
  assert.deepEqual(cuts, [3, 4]);
  assert.deepEqual(resyncs, ["stream_restarted"]);
  live.close();
});

test("equal subscriptions share one on the server until the last one closes", async () => {
  const start = node.peers.length;
  const live = client.live();
  const first: number[] = [];
  const second: number[] = [];
  const one = live.subscribe({ topic: "cuts", onEvent: (event: TopicEvents["cuts"]) => first.push(event.data.cut.height) });
  const two = live.subscribe({ topic: "cuts", onEvent: (event: TopicEvents["cuts"]) => second.push(event.data.cut.height) });
  const peer = await node.peer(start);
  await waitFor(() => peer.received.length === 1);
  send(peer, "subscribed", { id: frames(peer)[0]?.data.id, subscription: 1, topic: "cuts" });
  send(peer, "notification", { subscription: 1, event: summary(3) });
  await waitFor(() => first.length === 1 && second.length === 1);

  one.close();
  send(peer, "notification", { subscription: 1, event: summary(4) });
  await waitFor(() => second.length === 2);
  assert.deepEqual(first, [3]);
  assert.equal(peer.received.length, 1);

  two.close();
  await waitFor(() => peer.received.length === 2);
  assert.equal(frames(peer)[1]?.type, "unsubscribe");
  assert.equal(frames(peer)[1]?.data.subscription, 1);
  live.close();
});

test("a subscription closed before its answer is released when the answer comes", async () => {
  const start = node.peers.length;
  const live = client.live();
  await opened(live);
  const peer = await node.peer(start);

  live.subscribe({ topic: "blocks", onEvent: () => {} }).close();
  const blocks: string[] = [];
  live.subscribe({ topic: "blocks", onEvent: (event: TopicEvents["blocks"]) => blocks.push(event.data.block_id) });
  await waitFor(() => peer.received.length === 1);
  send(peer, "subscribed", { id: frames(peer)[0]?.data.id, subscription: 5, topic: "blocks" });
  const block = { block_id: ID, parents: [], transactions: 0, reward_address: "ttrai1qyqszqgp", miner_tag: null, seen_at_millis: 1 };
  send(peer, "notification", { subscription: 5, event: { type: "block_accepted", data: block } });
  await waitFor(() => blocks.length === 1);
  assert.equal(peer.received.length, 1);

  live.subscribe({ topic: "rates", onEvent: () => {} }).close();
  await waitFor(() => peer.received.length === 2);
  send(peer, "subscribed", { id: frames(peer)[1]?.data.id, subscription: 6, topic: "rates" });
  await waitFor(() => peer.received.length === 3);
  assert.equal(frames(peer)[2]?.type, "unsubscribe");
  assert.equal(frames(peer)[2]?.data.subscription, 6);
  live.close();
});

test("frames are paced to what the target accepts", async () => {
  const addresses = Array.from({ length: 12 }, (_, index) => `ttrai1${"q".repeat(30)}${String(index).padStart(2, "0")}`);
  const spread = async (live: LiveSocket, index: number): Promise<number> => {
    for (const address of addresses) {
      live.subscribe({ topic: "addresses", addresses: [address], onEvent: () => {} });
    }
    const peer = await node.peer(index);
    await waitFor(() => peer.received.length >= 1);
    const started = Date.now();
    await waitFor(() => peer.received.length === addresses.length);
    live.close();
    return Date.now() - started;
  };
  const api = await spread(client.live(), node.peers.length);
  const own = new TenraiClient({ url: node.url, target: "node", reconnect: fast, retries: 0 });
  const direct = await spread(own.live(), node.peers.length);
  assert.ok(api >= 350, `the api target sent 12 frames in ${api} ms`);
  assert.ok(direct < 100, `the node target sent 12 frames in ${direct} ms`);
});

test("a working connection resets the reconnect delay", async () => {
  const start = node.peers.length;
  const live = client.live();
  let opens = 0;
  const delays: number[] = [];
  live.on("open", () => {
    opens += 1;
  });
  live.on("close", (info) => delays.push(info.retryInMillis ?? -1));
  for (let index = 0; index < 5; index += 1) {
    await waitFor(() => opens === index + 1);
    const peer = await node.peer(start + index);
    const answered = live.ping();
    await waitFor(() => peer.received.length === 1);
    send(peer, "pong", { id: frames(peer)[0]?.data.id });
    await answered;
    peer.socket.terminate();
  }
  await waitFor(() => delays.length === 5);
  assert.ok(delays.every((delay) => delay > 0 && delay <= fast.minDelayMillis), `delays ${delays.join(", ")}`);
  live.close();
});

test("socket requests resolve, fail with the API error, and survive a reconnect", async () => {
  const start = node.peers.length;
  const live = client.live();
  const first = await node.peer(start);
  const head = live.request<{ height: number }>("/v1/chain/head");
  const missing = live.request("/v1/blocks/" + ID);
  await waitFor(() => first.received.length === 2);
  const [one, two] = first.received as Array<{ data: { id: number; path: string } }>;
  assert.equal(one?.data.path, "/v1/chain/head");
  send(first, "response", { id: two?.data.id, status: 404, body: { api_version: 1, code: "not_found", message: "no block" } });
  await assert.rejects(missing, (error: unknown) => error instanceof TenraiApiError && error.code === "not_found");
  first.socket.terminate();

  const second = await node.peer(start + 1);
  await waitFor(() => second.received.length === 1);
  const resent = second.received[0] as { data: { id: number; path: string } };
  assert.equal(resent.data.path, "/v1/chain/head");
  send(second, "response", { id: resent.data.id, status: 200, body: { height: 12 } });
  assert.deepEqual(await head, { height: 12 });
  live.close();
});

test("the api target keeps four socket requests in flight", async () => {
  const start = node.peers.length;
  const live = client.live();
  const peer = await node.peer(start);
  const answers = Array.from({ length: 6 }, (_, index) => live.request(`/v1/cuts/${index}`));
  await waitFor(() => peer.received.length === 4);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(peer.received.length, 4);
  send(peer, "response", { id: frames(peer)[0]?.data.id, status: 200, body: {} });
  await waitFor(() => peer.received.length === 5);
  for (const frame of frames(peer).slice(1)) {
    send(peer, "response", { id: frame.data.id, status: 200, body: {} });
  }
  await waitFor(() => peer.received.length === 6);
  send(peer, "response", { id: frames(peer)[5]?.data.id, status: 200, body: {} });
  assert.equal((await Promise.all(answers)).length, 6);
  live.close();
});

test("sent request timeouts pump queued reads and late replies do not release credit twice", async (t) => {
  const deadlines = requestDeadlines(t);
  const start = node.peers.length;
  const live = client.live(deadlines.options);
  t.after(() => live.close());
  const peer = await node.peer(start);
  const paths = Array.from({ length: 6 }, (_, index) => `/v1/cuts/${index}`);
  const outcomes = Promise.allSettled(paths.map((path) => live.request<{ path: string }>(path)));
  const requests = () => frames(peer).filter((frame) => frame.type === "request");
  await waitFor(() => requests().length === 4);
  const expiredId = requests()[0]?.data.id;

  // A queued call expires without releasing any of the four sent-call credits.
  deadlines.expire(4);
  await pongBarrier(live, peer);
  assert.equal(requests().length, 4);
  deadlines.expire(0);
  await waitFor(() => requests().length === 5);
  const tail = live.request<{ path: string }>("/v1/cuts/tail");
  const tailOutcome = Promise.allSettled([tail]);
  send(peer, "response", { id: expiredId, status: 200, body: { path: "late expired reply" } });
  await pongBarrier(live, peer);
  assert.equal(requests().length, 5, "a late response cannot pump an extra request");

  send(peer, "response", { id: requests()[1]?.data.id, status: 200, body: { path: paths[1] } });
  await waitFor(() => requests().length === 6);
  for (const frame of requests().slice(2)) {
    const path = (frame.data as Frame["data"] & { path: string }).path;
    send(peer, "response", { id: frame.data.id, status: 200, body: { path } });
  }
  const answers = await outcomes;
  for (const index of [0, 4]) {
    const answer = answers[index];
    assert.ok(answer && answer.status === "rejected");
    assert.ok(answer.reason instanceof TenraiTimeoutError);
  }
  for (const index of [1, 2, 3, 5]) {
    assert.deepEqual(answers[index], { status: "fulfilled", value: { path: paths[index] } });
  }
  assert.deepEqual(await tailOutcome, [{ status: "fulfilled", value: { path: "/v1/cuts/tail" } }]);
  assert.equal(node.peers.length, start + 1, "the same live connection recovered");
});

test("the original call deadline releases its replayed request after reconnect", async (t) => {
  const deadlines = requestDeadlines(t);
  const start = node.peers.length;
  const live = client.live(deadlines.options);
  t.after(() => live.close());
  const first = await node.peer(start);
  const expired = live.request("/v1/cuts/replayed");
  const rejected = assert.rejects(expired, TenraiTimeoutError);
  await waitFor(() => first.received.length === 1);
  const oldId = frames(first)[0]?.data.id;
  first.socket.terminate();
  const peer = await node.peer(start + 1);
  const requests = () => frames(peer).filter((frame) => frame.type === "request");
  await waitFor(() => requests().length === 1);
  const replayedId = requests()[0]?.data.id;
  assert.notEqual(replayedId, oldId);
  deadlines.expire(0);
  await rejected;

  const paths = Array.from({ length: 5 }, (_, index) => `/v1/cuts/after-reconnect-${index}`);
  const outcomes = Promise.allSettled(paths.map((path) => live.request<{ path: string }>(path)));
  await waitFor(() => requests().length === 5);
  for (const id of [oldId, replayedId]) send(peer, "response", { id, status: 200, body: { path: "late replay" } });
  await pongBarrier(live, peer);
  assert.equal(requests().length, 5);
  send(peer, "response", { id: requests()[1]?.data.id, status: 200, body: { path: paths[0] } });
  await waitFor(() => requests().length === 6);
  for (const frame of requests().slice(2)) {
    const path = (frame.data as Frame["data"] & { path: string }).path;
    send(peer, "response", { id: frame.data.id, status: 200, body: { path } });
  }
  assert.deepEqual(await outcomes, paths.map((path) => ({ status: "fulfilled", value: { path } })));
  assert.equal(node.peers.length, start + 2);
});

test("all timed-out api and node requests leave room for a fresh read", async (t) => {
  const deadlines = requestDeadlines(t);
  for (const [target, slots] of [["api", 4], ["node", 8]] as const) {
    const start = node.peers.length;
    const own = new TenraiClient({ url: node.url, target, reconnect: fast, retries: 0 });
    const live = own.live(deadlines.options);
    t.after(() => live.close());
    const peer = await node.peer(start);
    const firstTimer = deadlines.count;
    const outcomes = Promise.allSettled(Array.from({ length: slots }, (_, index) => live.request(`/v1/cuts/lost-${index}`)));
    const requests = () => frames(peer).filter((frame) => frame.type === "request");
    await waitFor(() => requests().length === slots);
    for (let index = firstTimer; index < firstTimer + slots; index++) deadlines.expire(index);
    assert.ok((await outcomes).every((answer) => answer.status === "rejected" && answer.reason instanceof TenraiTimeoutError));
    const fresh = live.request<{ height: number }>("/v1/chain/head");
    const freshOutcome = Promise.allSettled([fresh]);
    await waitFor(() => requests().length === slots + 1);
    send(peer, "response", { id: requests().at(-1)?.data.id, status: 200, body: { height: 12 } });
    assert.deepEqual(await freshOutcome, [{ status: "fulfilled", value: { height: 12 } }]);
    assert.equal(node.peers.length, start + 1);
    live.close();
  }
});

test("a transaction subscription is renewed after a resync", async () => {
  const start = node.peers.length;
  const live = client.live();
  const lifecycles: string[] = [];
  const resyncs: string[] = [];
  live.subscribe({
    topic: "transaction",
    transactionId: ID,
    onEvent: (event: TopicEvents["transaction"]) => lifecycles.push(event.data.lifecycle),
    onResync: (reason) => resyncs.push(reason),
  });
  const peer = await node.peer(start);
  await waitFor(() => peer.received.length === 1);
  send(peer, "subscribed", { id: frames(peer)[0]?.data.id, subscription: 3, topic: "transaction" });
  const status = (lifecycle: string) => ({
    type: "transaction_status",
    data: {
      api_version: 1,
      transaction_id: ID,
      lifecycle,
      observed_work: lifecycle === "processing" ? null : { block_id: ID },
      registered_cut: null,
      finalized_cut: null,
      failure: null,
    },
  });
  send(peer, "notification", { subscription: 3, event: status("processing") });
  send(peer, "resync_required", { subscription: 3, reason: "stream_lagged" });
  await waitFor(() => peer.received.length === 3);
  assert.equal(frames(peer)[1]?.type, "unsubscribe");
  assert.equal(frames(peer)[1]?.data.subscription, 3);
  assert.equal(frames(peer)[2]?.type, "subscribe");
  send(peer, "subscribed", { id: frames(peer)[2]?.data.id, subscription: 4, topic: "transaction" });
  send(peer, "notification", { subscription: 4, event: status("receiving") });
  await waitFor(() => lifecycles.length === 2);
  assert.deepEqual(lifecycles, ["processing", "receiving"]);
  assert.deepEqual(resyncs, ["stream_lagged"]);
  live.close();
});

test("a refused subscription reports its error", async () => {
  const start = node.peers.length;
  const live = client.live();
  const errors: TenraiApiError[] = [];
  live.subscribe({ topic: "addresses", addresses: ["ttrai1qyqszqgpqyqszqgp"], onEvent: () => {}, onError: (error) => errors.push(error) });
  const peer = await node.peer(start);
  await waitFor(() => peer.received.length === 1);
  const frame = peer.received[0] as { data: { id: number; addresses: string[] } };
  assert.deepEqual(frame.data.addresses, ["ttrai1qyqszqgpqyqszqgp"]);
  send(peer, "error", { id: frame.data.id, error: { api_version: 1, code: "invalid_request", message: "unknown address" } });
  await waitFor(() => errors.length === 1);
  assert.equal(errors[0]?.message, "unknown address");
  assert.throws(() => live.subscribe({ topic: "transaction", transactionId: "nope", onEvent: () => {} }), TypeError);
  live.close();
});

test("a temporary refusal is retried and a final one without onError reaches the error event", async () => {
  const start = node.peers.length;
  const live = client.live();
  const errors: string[] = [];
  const resyncs: string[] = [];
  live.on("error", (error) => errors.push(error.message));
  live.subscribe({ topic: "sync", onEvent: () => {}, onResync: (reason) => resyncs.push(reason) });
  const peer = await node.peer(start);
  await waitFor(() => peer.received.length === 1);
  const busy = { api_version: 1, code: "unavailable", message: "the node is busy; retry shortly", retry_after_millis: 250 };
  send(peer, "error", { id: frames(peer)[0]?.data.id, error: busy });
  await waitFor(() => peer.received.length === 2);
  send(peer, "subscribed", { id: frames(peer)[1]?.data.id, subscription: 2, topic: "sync" });
  await waitFor(() => resyncs.length === 1);
  assert.deepEqual(errors, []);

  live.subscribe({ topic: "rates", onEvent: () => {} });
  await waitFor(() => peer.received.length === 3);
  const off = { api_version: 1, code: "invalid_request", message: "this topic is switched off", retry_after_millis: null };
  send(peer, "error", { id: frames(peer)[2]?.data.id, error: off });
  await waitFor(() => errors.length === 1);
  assert.equal(errors[0], "this topic is switched off");
  live.close();
});

class ClockSocket {
  static instances: ClockSocket[] = [];
  readonly protocol: string;
  readyState = 0;
  readonly sent: Frame[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(_url: string, protocols?: string | string[]) {
    this.protocol = typeof protocols === "string" ? protocols : protocols?.[0] ?? "";
    ClockSocket.instances.push(this);
  }

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Frame);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }

  message(type: string, data: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ type, data }) } as MessageEvent);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

const clockFactory = ClockSocket as unknown as WebSocketConstructor;
const clockBackoff = { minDelayMillis: 1_000, maxDelayMillis: 1_000 };

function clock(t: TestContext): void {
  ClockSocket.instances = [];
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000 });
  t.mock.method(performance, "now", () => Date.now());
}

async function clockLive(t: TestContext, options: LiveSocketOptions = {}) {
  clock(t);
  const own = new TenraiClient({ url: "http://127.0.0.1:1", WebSocket: clockFactory, reconnect: clockBackoff, retries: 0 });
  const live = own.live({ framesPerSecond: 1, ...options });
  t.after(() => live.close());
  await Promise.resolve();
  const socket = ClockSocket.instances[0];
  assert.ok(socket);
  return { live, socket };
}

test("the shared connection replaces a stalled upgrade and ignores the old socket's late events", (t) => {
  clock(t);
  let opens = 0;
  const failures: unknown[] = [];
  const connection = new Connection({ factory: clockFactory, url: () => "ws://example.test", protocol: "test", maxMessageChars: 1024,
    idleMillis: 60_000, reconnect: clockBackoff }, {
    opened: () => { opens += 1; }, message: () => {}, closed: () => true, failed: (error) => failures.push(error),
  });
  t.after(() => connection.stop());
  connection.start();
  const first = ClockSocket.instances[0];
  assert.ok(first);
  t.mock.timers.tick(14_999);
  assert.equal(first.readyState, 0);
  t.mock.timers.tick(1);
  assert.equal(first.readyState, 3);
  assert.ok(failures[0] instanceof TenraiTimeoutError);
  t.mock.timers.tick(1_000);
  const second = ClockSocket.instances[1];
  assert.ok(second);
  first.open();
  first.close();
  assert.equal(opens, 0);
  second.open();
  assert.equal(opens, 1);
  assert.equal(connection.open, true);
  connection.stop();
  t.mock.timers.tick(60_000);
  assert.equal(ClockSocket.instances.length, 2);
});

test("a paced subscription gets thirty seconds after sending despite other live traffic and renews after timeout", async (t) => {
  const { live, socket } = await clockLive(t);
  const errors: unknown[] = [];
  const resyncs: string[] = [];
  live.on("error", (error) => errors.push(error));
  live.subscribe({ topic: "cuts", onEvent: () => {}, onResync: (reason) => resyncs.push(reason) });
  live.subscribe({ topic: "sync", onEvent: () => {}, onResync: (reason) => resyncs.push(reason) });
  socket.open();
  const cuts = socket.sent[0];
  assert.ok(cuts);
  socket.message("subscribed", { id: cuts.data.id, subscription: 1, topic: "cuts" });
  t.mock.timers.tick(999);
  assert.equal(socket.sent.length, 1);
  t.mock.timers.tick(1);
  const sync = socket.sent[1];
  assert.ok(sync);
  socket.message("pong", { id: sync.data.id });
  for (let index = 0; index < 29; index += 1) {
    socket.message("notification", { subscription: 1, event: summary(index + 1) });
    t.mock.timers.tick(1_000);
  }
  t.mock.timers.tick(999);
  assert.equal(socket.readyState, 1);
  t.mock.timers.tick(1);
  assert.equal(socket.readyState, 3);
  assert.ok(errors[0] instanceof TenraiTimeoutError);
  t.mock.timers.tick(1_000);
  const recovered = ClockSocket.instances[1];
  assert.ok(recovered);
  recovered.open();
  const renewedCuts = recovered.sent[0];
  assert.ok(renewedCuts);
  recovered.message("subscribed", { id: renewedCuts.data.id, subscription: 2, topic: "cuts" });
  t.mock.timers.tick(1_000);
  const renewedSync = recovered.sent[1];
  assert.ok(renewedSync);
  recovered.message("subscribed", { id: renewedSync.data.id, subscription: 3, topic: "sync" });
  socket.message("subscribed", { id: sync.data.id, subscription: 99, topic: "sync" });
  t.mock.timers.tick(30_000);
  assert.equal(ClockSocket.instances.length, 2);
  assert.equal(recovered.readyState, 1);
  assert.deepEqual(resyncs, ["stream_restarted", "stream_restarted"]);
});

test("an explicit ping expires after actual send even with other traffic and a later ping still resolves", async (t) => {
  const { live, socket } = await clockLive(t);
  live.subscribe({ topic: "cuts", onEvent: () => {} });
  socket.open();
  const cuts = socket.sent[0];
  assert.ok(cuts);
  socket.message("subscribed", { id: cuts.data.id, subscription: 1, topic: "cuts" });
  const answer = live.ping();
  const expired = assert.rejects(answer, TenraiTimeoutError);
  t.mock.timers.tick(999);
  assert.equal(socket.sent.length, 1);
  t.mock.timers.tick(1);
  const ping = socket.sent[1];
  assert.ok(ping);
  socket.message("subscribed", { id: ping.data.id, subscription: 7, topic: "cuts" });
  for (let index = 0; index < 14; index += 1) {
    socket.message("notification", { subscription: 1, event: summary(index + 1) });
    t.mock.timers.tick(1_000);
  }
  t.mock.timers.tick(999);
  assert.equal(socket.readyState, 1);
  t.mock.timers.tick(1);
  await expired;
  assert.equal(socket.readyState, 1);
  socket.message("pong", { id: ping.data.id });
  const next = live.ping();
  const request = socket.sent.at(-1);
  assert.ok(request);
  t.mock.timers.tick(17);
  socket.message("pong", { id: request.data.id });
  assert.equal(await next, 17, "round-trip timing excludes time in the paced queue");
  t.mock.timers.tick(15_000);
  assert.equal(socket.readyState, 1);
});

test("refusal clears its subscribe deadline and close settles a pending ping without a later restart", async (t) => {
  const { live, socket } = await clockLive(t);
  const refused: string[] = [];
  live.subscribe({ topic: "cuts", onEvent: () => {} });
  live.subscribe({ topic: "rates", onEvent: () => {}, onError: (error) => refused.push(error.message) });
  socket.open();
  const cuts = socket.sent[0];
  assert.ok(cuts);
  socket.message("subscribed", { id: cuts.data.id, subscription: 1, topic: "cuts" });
  t.mock.timers.tick(1_000);
  const rates = socket.sent[1];
  assert.ok(rates);
  socket.message("error", { id: rates.data.id, error: { api_version: 1, code: "invalid_request", message: "refused" } });
  for (let index = 0; index < 31; index += 1) {
    socket.message("notification", { subscription: 1, event: summary(index + 1) });
    t.mock.timers.tick(1_000);
  }
  assert.deepEqual(refused, ["refused"]);
  assert.equal(socket.readyState, 1);
  const closed = assert.rejects(live.ping(), TenraiNetworkError);
  live.close();
  await closed;
  t.mock.timers.tick(60_000);
  assert.equal(ClockSocket.instances.length, 1);
});

test("an unanswered dropped group is removed on recovery while the remaining subscription renews", async (t) => {
  const { live, socket } = await clockLive(t, { framesPerSecond: 2 });
  const dropped = live.subscribe({ topic: "cuts", onEvent: () => {} });
  live.subscribe({ topic: "sync", onEvent: () => {} });
  socket.open();
  const sync = socket.sent[1];
  assert.ok(sync);
  socket.message("subscribed", { id: sync.data.id, subscription: 2, topic: "sync" });
  dropped.close();
  for (let index = 0; index < 30; index += 1) {
    socket.message("pong", { id: 0 });
    t.mock.timers.tick(1_000);
  }
  assert.equal(socket.readyState, 3);
  t.mock.timers.tick(1_000);
  const recovered = ClockSocket.instances[1];
  assert.ok(recovered);
  recovered.open();
  assert.deepEqual(recovered.sent.map((frame) => frame.data.topic), ["sync"]);
  const request = recovered.sent[0];
  assert.ok(request);
  recovered.message("subscribed", { id: request.data.id, subscription: 3, topic: "sync" });
  t.mock.timers.tick(30_000);
  assert.equal(ClockSocket.instances.length, 2);
});
