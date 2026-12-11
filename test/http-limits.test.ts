import assert from "node:assert/strict";
import { test } from "node:test";
import { Transport, type CallOptions } from "../src/http.ts";
import { TenraiClient, TenraiResponseError, TenraiTimeoutError } from "../src/index.ts";
import { json } from "./support/fetch.ts";

test("a per-call evidence cap can tighten but cannot increase the transport response cap", async () => {
  const transport = new Transport({ retries: 0, maxResponseBytes: 16, fetch: (async () => json({ value: "0123456789" })) as typeof fetch });
  await assert.rejects(transport.get("/v1/node/info", undefined, { maxResponseBytes: 1000 }), TenraiResponseError);
  const roomy = new Transport({ retries: 0, maxResponseBytes: 1000, fetch: (async () => json({ value: "0123456789" })) as typeof fetch });
  await assert.rejects(roomy.get("/v1/node/info", undefined, { maxResponseBytes: 16 }), TenraiResponseError);
  await assert.rejects(roomy.get("/v1/node/info", undefined, { maxResponseBytes: 0 }), RangeError);
});

test("per-call options cannot overwrite the method/path/signature requirement at runtime", async () => {
  let checked = 0;
  const paths: string[] = [];
  const transport = new Transport({ retries: 0, fetch: (async (url, init) => {
    paths.push(new URL(String(url)).pathname);
    assert.equal(init?.method, "GET");
    return json({ value: 1 });
  }) as typeof fetch, verify: { verify: () => { checked += 1; } } });
  await transport.get("/v1/node/info", undefined, { unsigned: true, method: "POST", path: "/v1/transactions", maxResponseBytes: 100 } as unknown as CallOptions);
  assert.deepEqual(paths, ["/v1/node/info"]);
  assert.equal(checked, 1);
});

test("caller abort bounds shared identity preparation without cancelling the other waiter", async () => {
  let release: (response: Response) => void = () => {};
  let entered: () => void = () => {};
  const identityEntered = new Promise<void>((resolve) => { entered = resolve; });
  let preparations = 0;
  let reads = 0;
  const transport = new Transport({ retries: 0, timeoutMillis: 1000, fetch: (async (url) => {
    if (new URL(String(url)).pathname === "/v1/node/identity") {
      entered();
      return new Promise<Response>((resolve) => { release = resolve; });
    }
    reads += 1;
    return json({ value: 1 });
  }) as typeof fetch, verify: {
    prepare: async (read) => { preparations += 1; await read(); }, verify: () => {},
  } });
  const abort = new AbortController();
  const first = transport.get("/v1/node/info", undefined, { signal: abort.signal });
  await identityEntered;
  const second = transport.get("/v1/node/info");
  const reason = new Error("cancel evidence check");
  abort.abort(reason);
  await assert.rejects(first, (error: unknown) => error === reason);
  release(json({}));
  assert.deepEqual(await second, { value: 1 });
  assert.equal(preparations, 1);
  assert.equal(reads, 1);
});

test("the call timeout includes identity preparation, queue wait and async verification", async () => {
  const alive = setInterval(() => {}, 100);
  try {
  let release: (response: Response) => void = () => {};
  const transport = new Transport({ retries: 0, timeoutMillis: 1000, fetch: (async () => new Promise<Response>((resolve) => { release = resolve; })) as typeof fetch,
    verify: { prepare: async (read) => { await read(); }, verify: () => {} } });
  try { await assert.rejects(transport.get("/v1/node/info", undefined, { timeoutMillis: 10 }), TenraiTimeoutError); }
  finally { release(json({})); }

  let first: (response: Response) => void = () => {};
  let began: () => void = () => {};
  const started = new Promise<void>((resolve) => { began = resolve; });
  let requests = 0;
  const queued = new Transport({ retries: 0, maxConcurrent: 1, requestsPerSecond: 0, fetch: (async () => {
    requests += 1;
    if (requests === 1) { began(); return new Promise<Response>((resolve) => { first = resolve; }); }
    return json({});
  }) as typeof fetch });
  const active = queued.get("/v1/node/info");
  await started;
  await assert.rejects(queued.get("/v1/node/info", undefined, { timeoutMillis: 10 }), TenraiTimeoutError);
  first(json({}));
  await active;
  await queued.get("/v1/node/info");
  assert.equal(requests, 2, "cancelled queue entry never starts or leaks its slot");

  let finish: () => void = () => {};
  const verified = new Transport({ retries: 0, fetch: (async () => json({})) as typeof fetch,
    verify: { verify: () => new Promise<void>((resolve) => { finish = resolve; }) } });
  try { await assert.rejects(verified.get("/v1/node/info", undefined, { timeoutMillis: 10 }), TenraiTimeoutError); }
  finally { finish(); }
  } finally { clearInterval(alive); }
});

test("tiny response chunks and a stalled body cannot defeat memory/deadline bounds", async () => {
  let cancelled = false;
  let chunks = 0;
  const transport = new Transport({ retries: 0, fetch: (async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) { chunks += 1; controller.enqueue(new Uint8Array()); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "application/json" } })) as typeof fetch });
  await assert.rejects(transport.get("/v1/node/info"), TenraiResponseError);
  assert.equal(cancelled, true);
  assert.ok(chunks <= 4098, "byte-free chunks are also bounded");
  let stopped = false;
  const stalled = new Transport({ retries: 0, fetch: (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { stopped = true; } }),
    { headers: { "content-type": "application/json" } })) as typeof fetch });
  const alive = setInterval(() => {}, 100);
  try { await assert.rejects(stalled.get("/v1/node/info", undefined, { timeoutMillis: 10 }), TenraiTimeoutError); }
  finally { clearInterval(alive); }
  assert.equal(stopped, true);
});

test("bridge link count is optional for old callers and bounded for proof callers", async () => {
  const seen: string[] = [];
  const client = new TenraiClient({ retries: 0, fetch: (async (url) => { seen.push(String(url)); return json({}); }) as typeof fetch });
  const after = "ab".repeat(258);
  await client.privateTransfers.finalityBridge(after);
  await client.privateTransfers.finalityBridge(after, { maxLinks: 1 });
  assert.equal(new URL(seen[0]!).searchParams.has("max_links"), false);
  assert.equal(new URL(seen[1]!).searchParams.get("max_links"), "1");
  assert.throws(() => client.privateTransfers.finalityBridge(after, { maxLinks: 0 }), RangeError);
  assert.throws(() => client.privateTransfers.finalityBridge(after, { maxLinks: 65 }), RangeError);
});

test("interactive proofs overtake waiting reads within the same connection cap", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const order: string[] = [];
  const transport = new Transport({ maxConcurrent: 1, requestsPerSecond: 0, fetch: async (url) => {
    order.push(new URL(String(url)).pathname);
    if (order.length === 1) {
      started.resolve();
      return release.promise;
    }
    return json({});
  } });
  const current = transport.get("/running");
  await started.promise;
  const history = transport.get("/history");
  const proof = transport.get("/proof", undefined, { priority: true });
  assert.deepEqual(order, ["/running"]);
  release.resolve(json({}));
  await Promise.all([current, history, proof]);
  assert.deepEqual(order, ["/running", "/proof", "/history"]);
});
