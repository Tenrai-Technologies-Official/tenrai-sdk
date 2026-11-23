import { testFinality } from "./support/finality.ts";
import assert from "node:assert/strict";
import { memorySendsLease } from "./support/private-store.ts";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { PrivateNotes, type PrivateNotesStore } from "../src/wallet/private-notes.ts";
import type { Bindings } from "../src/wallet/runtime.ts";
import { apiError, json, routedFetch } from "./support/fetch.ts";

const NODE = "http://127.0.0.1:28701/";
const ROOT = "cd".repeat(48);
const HEAD = "ab".repeat(258);

type Request = Record<string, unknown> & { kind: string };

/** Plays the WASM's part: asks for what a script says and records what it was given. */
class FakeScan {
  given: [string, unknown][] = [];
  unsaved = 0n;
  seals = 0;
  rescan: boolean | undefined;
  recordsRead = false;
  readonly script: Request[];

  constructor(script: Request[]) {
    this.script = script;
  }

  privateAddress(): string {
    return "dtrai1private";
  }
  damaged(): boolean {
    return false;
  }
  rolledBackFrom(): bigint | undefined {
    return 77n;
  }
  start(rescan: boolean): void {
    this.rescan = rescan;
  }
  next(): string {
    return JSON.stringify(this.script[0] ?? { kind: "done" });
  }
  #took(name: string, answer: string): void {
    this.given.push([name, JSON.parse(answer)]);
    this.script.shift();
  }
  startLocal(): void { this.given.push(["local_start", "ready"]); this.script.shift(); }
  localWriteBytes(): Uint8Array { return new Uint8Array([7, 8, 9]); }
  localWritten(): void { this.given.push(["local_write", "durable"]); this.script.shift(); }
  takeLocalRead(bytes: Uint8Array): void { this.given.push(["local_read", [...bytes]]); this.script.shift(); }
  takeAnchor(answer: string): void {
    this.#took("anchor", answer);
  }
  takeBridge(answer: string): void {
    this.#took("bridge", answer);
  }
  takeCutProof(answer: string): void {
    this.#took("cut_proof", answer);
  }
  takeNotes(answer: string): void {
    this.#took("notes", answer);
    this.unsaved += 1n;
  }
  takeSpendProof(answer: string): void {
    this.#took("spend_proof", answer);
  }
  takeSpendKeys(answer: string): void {
    this.#took("spend_keys", answer);
  }
  spendProofRefused(): void {
    this.given.push(["spend_proof", "refused"]);
    this.script[0] = { kind: "spend_keys", at_height: 9, after: null };
  }
  spendKeysRefused(): void {
    this.given.push(["spend_keys", "refused"]);
    this.script.shift();
  }
  notesRefused(): void {
    this.given.push(["notes", "refused"]);
    this.script.shift();
  }
  selectedRecords: string[] = [];
  beginRecords(addresses: string): void {
    this.selectedRecords = JSON.parse(addresses) as string[];
    this.recordsRead = false;
  }
  registered(): boolean { return true; }
  recordsFrom(): bigint | undefined {
    return this.recordsRead ? undefined : 0n;
  }
  takeRecords(answer: string): void {
    this.given.push(["records", JSON.parse(answer)]);
    this.recordsRead = true;
  }
  unsavedRows(): bigint {
    return this.unsaved;
  }
  summary(): string {
    return JSON.stringify({ height: 40, balance_atoms: "1500000000",note_count:"1",note_cursor:"4", notes: [{ note: 3, value_atoms: "1500000000" }] });
  }
  inventoryRoots():string{return JSON.stringify({roots:[],sealed_byte_budget:"999999999"});}
  inventoryNext():string{return JSON.stringify({kind:"done"});}
  inventoryResult():string{return JSON.stringify({notes:[{note:3,value_atoms:"1500000000",note_commitment:"33".repeat(48)}],next_note:null});}
  beginNotePage():void{}
  checkpointWritten():void{this.given.push(["checkpoint","written"]);this.script.shift();}
  scratchGeneration():string|undefined{return this.script.some((row)=>row.kind==="local_write")?"de".repeat(48):undefined;}
  verifiedHead(): string { throw new Error("this scan transport fixture has no pending payments"); }
  statementFrameInfo(): string { throw new Error("no pending frame in this fixture"); }
  statementSourcesUnspent(): boolean { return false; }
  statementProofRequest(): string { throw new Error("no pending payment in this fixture"); }
  takeStatementBridge(): void { throw new Error("no pending payment in this fixture"); }
  verifyStatementExecution(): string { throw new Error("no pending payment in this fixture"); }
  seal(): Uint8Array {
    this.seals += 1;
    this.unsaved = 0n;
    return new Uint8Array([this.seals]);
  }
  mark(): Uint8Array {
    return new Uint8Array([9, this.seals]);
  }
  sealSends(plaintext: Uint8Array): Uint8Array {
    return plaintext;
  }
  openSends(sealed: Uint8Array): Uint8Array {
    return sealed;
  }
  free(): void {}
}

function bindings(script: Request[], opened: unknown[] = []): { wasm: Bindings; scans: FakeScan[] } {
  const scans: FakeScan[] = [];
  const PrivateScan = function (...values: unknown[]) {
    opened.push(values.slice(1));
    const scan = new FakeScan(script);
    scans.push(scan);
    return scan;
  };
  return { wasm: { PrivateScan } as unknown as Bindings, scans };
}

function memoryStore(saved: Record<string, Uint8Array> = {}): PrivateNotesStore & { values: Map<string, Uint8Array> } {
  const values = new Map(Object.entries(saved));
  return {
    values,
    id:"transport-private-account",
    acquireSendsLease: memorySendsLease(),
    async read(name) {
      return values.get(name) ?? null;
    },
    async write(name, bytes) {
      values.set(name, bytes);
    },
  };
}

test("close waits for a deferred refresh turn before freeing its scan and releasing ownership", async () => {
  let finish: (response: Response) => void = () => {};
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const { fetch } = routedFetch({ "GET /v1/private/anchor": () => { entered(); return new Promise<Response>((resolve) => { finish = resolve; }); } });
  const { wasm, scans } = bindings([{ kind: "anchor" }]);
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, new TenraiClient({ fetch, retries: 0 }), { store: memoryStore() });
  let freed = false;
  scans[0]!.free = () => { freed = true; };
  const refresh = notes.refresh();
  const ended = assert.rejects(refresh, /closed/);
  await started;
  const closing = notes.close();
  assert.equal(freed, false);
  finish(json({}));
  await ended;
  await closing;
  assert.equal(freed, true);
  assert.deepEqual(scans[0]!.given, [], "an aborted response never calls into a freed scan");
});

test("a refresh carries each answer to the protocol WASM and saves the state and its mark", async () => {
  const { fetch, seen } = routedFetch({
    "GET /v1/private/anchor": () => json({ height: 40 }),
    "GET /v1/finality/bridge": () => json({ target_height: 29 }),
    "GET /v1/finality/cuts/40": () => json({ height: 40 }),
    "GET /v1/private/notes": () => json({ notes: [] }),
    "GET /v1/private/nullifier-updates": () => json({ proof: "", next_height: null }),
  });
  const client = new TenraiClient({ url: NODE, fetch });
  const opened: unknown[] = [];
  const { wasm, scans } = bindings(
    [
      { kind: "anchor" },
      { kind: "bridge", after: HEAD },
      { kind: "cut_proof", height: 40 },
      { kind: "notes", from: 0 },
      { kind: "spend_proof", from_height: 12, at_height: 40, root: ROOT },
    ],
    opened,
  );
  const store = memoryStore({ state: new Uint8Array([7]), mark: new Uint8Array([8]) });
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store });
  assert.deepEqual(opened[0], ["development", undefined, 0, new Uint8Array([7]), new Uint8Array([8])]);
  assert.equal(notes.address, "dtrai1private");
  assert.equal(notes.rolledBackFrom, 77);
  const result = await notes.refresh();
  assert.deepEqual(result, { height: 40, balanceAtoms: 1_500_000_000n,reservedAtoms:0n,reservedNoteCount:0n, notes: [{ note: 3, valueAtoms: 1_500_000_000n,noteCommitment:"33".repeat(48) }], noteCount:1n,noteCursor:4n,nextNote:null, received: [] });
  assert.deepEqual(seen, [
    "GET /v1/private/anchor",
    "GET /v1/finality/bridge",
    "GET /v1/finality/cuts/40",
    "GET /v1/private/notes",
    "GET /v1/private/nullifier-updates",
  ]);
  assert.deepEqual(scans[0]?.given.map(([name]) => name), ["anchor", "bridge", "cut_proof", "notes", "spend_proof"]);
  assert.deepEqual(store.values.get("state"), new Uint8Array([2]));
  assert.deepEqual(store.values.get("mark"), new Uint8Array([9, 2]));
});

test("a node that holds neither way of reading the spends is told so, other failures pass through", async () => {
  const { fetch } = routedFetch({
    "GET /v1/private/nullifier-updates": () => apiError(404, "not_found", "this node cannot prove the spends from there"),
    "GET /v1/private/nullifier-keys": () => apiError(404, "not_found", "this node does not hold the private rows from there"),
  });
  const client = new TenraiClient({ url: NODE, fetch });
  const { wasm, scans } = bindings([{ kind: "spend_proof", from_height: 3, at_height: 9, root: ROOT }]);
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store: memoryStore() });
  await notes.refresh();
  assert.deepEqual(scans[0]?.given, [
    ["spend_proof", "refused"],
    ["spend_keys", "refused"],
  ]);

  const failing = routedFetch({
    "GET /v1/private/nullifier-updates": () => apiError(500, "internal", "the node failed"),
  });
  const other = await PrivateNotes.open(
    bindings([{ kind: "spend_proof", from_height: 3, at_height: 9, root: ROOT }]).wasm,
    testFinality({}) as never,
    "development",
    0,
    new TenraiClient({ url: NODE, fetch: failing.fetch, retries: 0 }),
    { store: memoryStore() },
  );
  await assert.rejects(other.refresh(), /the node failed/);
});

test("a node that holds no notes from there lets the scan decide, with the record log read first", async () => {
  const records = { api_version: 1, rows: [], next: null };
  const { fetch, seen } = routedFetch({
    "GET /v1/private/notes": () =>
      apiError(404, "not_found", "this node does not hold the private rows from there"),
    "GET /v1/private/records": () => json(records),
  });
  const client = new TenraiClient({ url: NODE, fetch });
  const { wasm, scans } = bindings([{ kind: "notes", from: 3 }]);
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0, client, { store: memoryStore() });
  await notes.refresh();
  assert.deepEqual(scans[0]?.given, [
    ["records", records],
    ["notes", "refused"],
  ]);
  assert.equal(seen.filter((key) => key === "GET /v1/private/notes").length, 1);
});

test("a read of notes that stops keeps what it read", async () => {
  let pages = 0;
  const { fetch } = routedFetch({
    "GET /v1/private/notes": () => (pages++ === 0 ? json({ notes: [] }) : apiError(500, "internal", "gone")),
  });
  const store = memoryStore();
  const notes = await PrivateNotes.open(
    bindings([
      { kind: "notes", from: 0 },
      {kind:"checkpoint"},
      { kind: "notes", from: 512 },
    ]).wasm,
    testFinality({}) as never,
    "development",
    0,
    new TenraiClient({ url: NODE, fetch, retries: 0 }),
    { store },
  );
  await assert.rejects(notes.refresh(), /gone/);
  assert.ok(store.values.has("state"), "the notes read so far were saved");
});

test("the routes take only what a client can verify", async () => {
  const { fetch, seen } = routedFetch({
    "GET /v1/finality/cuts/7": () => json({ height: 7 }),
  });
  const client = new TenraiClient({ url: NODE, fetch });
  await client.privateTransfers.finalizedCutProof(7);
  assert.deepEqual(seen, ["GET /v1/finality/cuts/7"]);
  assert.throws(() => client.privateTransfers.finalizedCutProof(-1), RangeError);
  assert.throws(() => client.privateTransfers.finalityBridge("xyz"), TypeError);
  assert.throws(
    () => client.privateTransfers.nullifierUpdate({ fromHeight: 1, atHeight: 2, root: "AB" }),
    TypeError,
  );
});


test("local encrypted writes are acknowledged after durability and interrupted checkpoint scratch is retained", async () => {
  const generation = "de".repeat(48);
  const { wasm, scans } = bindings([
    { kind: "checkpoint" },
    { kind: "local_write", generation, page: "1-0-0" },
    { kind: "local_read", generation, page: "1-0-0" },
  ]);
  let release!: () => void;
  let writing!: () => void;
  const entered = new Promise<void>((resolve) => { writing = resolve; });
  const committed = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const store = memoryStore();
  store.localPages = {
    async clearRecovery() { throw new Error("a checkpoint must retain its generation"); },
    async clearExcept(value){assert.equal(value,generation);events.push("retain-generation");},
    async write(generation_, page, bytes) {
      assert.equal(generation_, generation);
      assert.equal(page, "1-0-0");
      assert.deepEqual([...bytes], [7, 8, 9]);
      events.push("write"); writing(); await committed;
    },
    async read() { events.push("read"); return new Uint8Array([7, 8, 9]); },
    async clear(value) { assert.equal(value, generation); events.push("clear-generation"); },
  };
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0,
    new TenraiClient({ retries: 0 }), { store });
  const refresh = notes.refresh();
  await entered;
  assert.deepEqual(scans[0]!.given.map(([kind]) => kind), ["checkpoint"]);
  const ended = assert.rejects(refresh, /closed|aborted/);
  const closing = notes.close();
  release();
  await ended;
  await closing;
  assert.deepEqual(events, ["retain-generation", "write"]);
  assert.deepEqual(scans[0]!.given.map(([kind]) => kind), ["checkpoint"],
    "no write acknowledgement or further WASM call after cancellation");
});


test("selected recipient lookup keeps owners local and uses only public global record cursors", async () => {
  const target = "dtrai1selected";
  const queries: string[][] = [];
  const { fetch } = routedFetch({
    "GET /v1/private/records": ({ url }) => {
      queries.push([...url.searchParams.keys()].sort());
      return json({ api_version: 1, records: [], next: null });
    },
  });
  const { wasm, scans } = bindings([]);
  const notes = await PrivateNotes.open(wasm, testFinality({}) as never, "development", 0,
    new TenraiClient({ fetch }), { store: memoryStore() });
  assert.equal(await notes.registered(target), true);
  assert.deepEqual(scans[0]!.selectedRecords, [target]);
  assert.deepEqual(queries, [["from", "limit"]], "no owner or selected record index is queried");
});


test("a million owned notes remain a local 128-row page and arrivals resume from the certified global cursor",async()=>{
  class VirtualScan extends FakeScan{
    after:bigint=-1n;limit=128;advanced=false;
    override beginNotePage(after?:string,limit=128):void{this.after=after===undefined?-1n:BigInt(after);this.limit=limit;}
    override summary():string{
      return JSON.stringify({height:40,balance_atoms:this.advanced?"1000001":"1000000",
        note_count:this.advanced?"1000001":"1000000",note_cursor:this.advanced?"2000002":"2000000"});
    }
    override inventoryResult():string{
      const end=this.advanced?2_000_002n:2_000_000n;
      const rows:object[]=[];let leaf=this.after+1n;
      if(leaf%2n!==0n)leaf++;
      while(leaf<end&&rows.length<this.limit){
        rows.push({note:Number(leaf),value_atoms:"1",note_commitment:leaf.toString(16).padStart(96,"0")});
        leaf+=2n;
      }
      return JSON.stringify({notes:rows,next_note:rows.length===this.limit?(rows.at(-1) as {note:number}).note:null});
    }
  }
  const scan=new VirtualScan([]);
  const wasm={PrivateScan:function(){return scan;}} as unknown as Bindings;
  const store=memoryStore();
  const notes=await PrivateNotes.open(wasm,testFinality({}) as never,"development",0,new TenraiClient({retries:0}),{store});
  const first=await notes.refresh();
  assert.equal(first.noteCount,1_000_000n);assert.equal(first.balanceAtoms,1_000_000n);
  assert.equal(first.notes.length,128);assert.deepEqual(first.received,[]);
  const next=await notes.page({after:first.nextNote!});
  assert.equal(next.notes.length,128);assert.ok(next.notes[0]!.note>first.notes.at(-1)!.note);
  scan.advanced=true;
  const second=await notes.refresh();
  assert.equal(second.noteCount,1_000_001n);
  assert.equal(second.notes.length,128);
  assert.equal(second.received.length,1);
  assert.equal(second.received[0]!.amountAtoms,"1");
  const journal=JSON.parse(new TextDecoder().decode(store.values.get("sends")));
  assert.equal(journal.nextLeaf,"2000002");
  await notes.close();
});
test("an uncertain manifest write latches the session before any later inventory collection",async()=>{
  const {wasm}=bindings([]);const store=memoryStore();const put=store.write;let fail=true;
  store.write=async(name,bytes)=>{if(name==="state"&&fail)throw new Error("uncertain disk commit");await put(name,bytes);};
  const notes=await PrivateNotes.open(wasm,testFinality({}) as never,"development",0,new TenraiClient({retries:0}),{store});
  await assert.rejects(notes.refresh(),/uncertain disk commit/);fail=false;
  await assert.rejects(notes.refresh(),/uncertain storage commit/);
  await notes.close();
});
