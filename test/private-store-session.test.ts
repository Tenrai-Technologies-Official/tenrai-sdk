import { testOutcomes } from "./support/outcomes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { PrivateStoreSession } from "../src/wallet/private-store-session.ts";
import { PrivateSends, type PrivateSend } from "../src/wallet/private-sends.ts";
import type { PrivateNotesStore } from "../src/wallet/private-notes.ts";
import { json, routedFetch } from "./support/fetch.ts";

/** Shared-backend lock stand-in. Distinct wrappers must contend; no production durability is claimed by this Map. */
function backend() {
  const rows = new Map<string, Uint8Array>();
  const outcomes = testOutcomes();
  let owned = false;
  let writeGate: Promise<void> | undefined;
  let entered: () => void = () => {};
  let reads = 0;
  let writes = 0;
  const wrapper = (): PrivateNotesStore => ({
    id:"shared-backend-memory",outcomes,
    async acquireSendsLease() {
      if (owned) throw new Error("another account-session owns this backend");
      owned = true;
      let released = false;
      return { release() { if (!released) { released = true; owned = false; } } };
    },
    async read(name) { reads += 1; return rows.get(name)?.slice() ?? null; },
    async write(name, bytes) { entered(); await writeGate; writes += 1; rows.set(name, bytes.slice()); },
  });
  return { rows, wrapper, reads: () => reads, writes: () => writes,
    delayWrite: (gate: Promise<void>, notice: () => void) => { writeGate = gate; entered = notice; },
    normalWrites: () => { writeGate = undefined; entered = () => {}; } };
}

test("different wrappers for one account cannot both restore or write its journal", async () => {
  const data = backend();
  const a = await PrivateStoreSession.acquire(data.wrapper());
  await assert.rejects(PrivateStoreSession.acquire(data.wrapper()), /another account-session/);
  assert.equal(data.reads(), 0);
  await a.store.write("sends", new Uint8Array([1, 2, 3]));
  a.close();
  await a.closed;
  const b = await PrivateStoreSession.acquire(data.wrapper());
  assert.deepEqual(await b.store.read("sends"), new Uint8Array([1, 2, 3]));
  b.close();
  await b.closed;
});

test("close keeps ownership until a started durable write commits; no late closed write may reach the new owner", async () => {
  const data = backend();
  const a = await PrivateStoreSession.acquire(data.wrapper());
  let finish: () => void = () => {};
  let started: () => void = () => {};
  const began = new Promise<void>((resolve) => { started = resolve; });
  data.delayWrite(new Promise<void>((resolve) => { finish = resolve; }), started);
  const write = a.store.write("sends", new Uint8Array([4, 5]));
  await began;
  a.close();
  await assert.rejects(PrivateStoreSession.acquire(data.wrapper()), /another account-session/);
  await assert.rejects(a.store.write("sends", new Uint8Array([9])), /closed/);
  assert.equal(data.writes(), 0);
  finish();
  await write;
  await a.closed;
  data.normalWrites();
  const b = await PrivateStoreSession.acquire(data.wrapper());
  assert.deepEqual(await b.store.read("sends"), new Uint8Array([4, 5]));
  await b.store.write("sends", new Uint8Array([6]));
  await assert.rejects(a.store.write("sends", new Uint8Array([9])), /closed/);
  assert.deepEqual(await b.store.read("sends"), new Uint8Array([6]));
  b.close();
  await b.closed;
});

test("a deferred accepted POST retains the lease through its closed continuation and preserves the original frame on reopen", async () => {
  const data = backend();
  const a = await PrivateStoreSession.acquire(data.wrapper());
  const digest = "ab".repeat(48);
  let ack: (response: Response) => void = () => {};
  let entered: () => void = () => {};
  const posted = new Promise<void>((resolve) => { entered = resolve; });
  const { fetch, seen } = routedFetch({ "POST /v1/private/transfers": ({ body }) => {
    assert.equal((body as { bytes: string }).bytes, "f077");
    entered();
    // This adapter deliberately returns a late answer even after cancellation.
    return new Promise<Response>((resolve) => { ack = resolve; });
  } });
  const client = new TenraiClient({ fetch, retries: 0 });
  const sealer = { sealSends: (value: Uint8Array) => value.slice(), openSends: (value: Uint8Array) => value.slice() };
  const sends = await PrivateSends.open(client, a.store, sealer, a);
  sends.useEvidence({ assertFinality:async()=>{}, validate: () => {}, pending: () => undefined, snapshot: () => ({ height: 100, notes: [3, 9] }), sourcesUnspent: () => false,
    execution: async () => { throw new Error("unused"); }, inputsUnspent: async () => false });
  const entry: PrivateSend = { digest, kind: "transfer", route: "transfers", amountAtoms: "1", feeAtoms: "1", validUntil: 400,
    sources: [3, 9], inputs: [], ownNoteCommitments: [], to: null, frameHex: "f077", time: 1, stage: "sending" };
  const sending = sends.send(entry);
  const ended = assert.rejects(sending, /closed/);
  await posted;
  sends.close();
  a.close();
  await assert.rejects(PrivateStoreSession.acquire(data.wrapper()), /another account-session/);
  ack(json({ api_version: 1, id: digest }));
  await ended;
  await a.closed;
  const b = await PrivateStoreSession.acquire(data.wrapper());
  const restored = await PrivateSends.open(client, b.store, sealer, b);
  assert.equal(restored.list()[0]?.digest, digest);
  assert.equal(restored.list()[0]?.frameHex, "f077");
  assert.deepEqual(restored.reservedNotes(), [3, 9]);
  assert.deepEqual(seen, ["POST /v1/private/transfers"]);
  await assert.rejects(sends.send({ ...entry, frameHex: "f078" }), /closed/);
  restored.close();
  b.close();
  await b.closed;
});

test("a custom store without cross-instance ownership cannot enable private sending", async () => {
  let reads = 0;
  await assert.rejects(PrivateStoreSession.acquire({ id:"missing-lease", async read() { reads += 1; return null; }, async write() {} }), /exclusive account-session lease/);
  assert.equal(reads, 0);
});
