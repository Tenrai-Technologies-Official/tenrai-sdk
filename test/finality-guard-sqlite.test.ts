import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "./support/sqlite.ts";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteFinalityGuardStore } from "../src/wallet/finality-guard-sqlite.ts";
import type { FinalityGuardSqlite } from "../src/wallet/finality-guard-store.ts";

const SCOPE = "root-fingerprint:12:chain:" + "12".repeat(48) + ":genesis:" + "34".repeat(48);
const TABLE = "tenrai_wallet_finality_guard_v1";
const bytes = (value: number): Uint8Array => new Uint8Array(64).fill(value);
async function fixture(work: (file: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "tenrai-finality-guard-"));
  try { await work(join(directory, "finality.sqlite")); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
function physicalProbe(file: string): ReturnType<typeof spawnSync> {
  const code = `import {DatabaseSync} from 'node:sqlite';let d;try{d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA busy_timeout=0;BEGIN EXCLUSIVE;COMMIT');console.log('available');}catch(e){console.error(String(e));process.exitCode=23;}finally{d?.close();}`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code, file], { encoding: "utf8", timeout: 10_000 });
}
function wrapper(database: DatabaseSync, exec: (sql: string) => unknown): FinalityGuardSqlite {
  return { get isTransaction() { return database.isTransaction; }, prepare: (sql) => database.prepare(sql), exec, close: () => database.close() };
}

test("disk guard survives close/reopen and actual native cross-account merges without retaining a lifetime lease", async () => {
  await fixture(async (file) => {
    const first = sqliteFinalityGuardStore(new DatabaseSync(file));
    const second = sqliteFinalityGuardStore(new DatabaseSync(file));
    await first.run(SCOPE, async (sealed, save) => { assert.equal(sealed, null); await save(bytes(1)); });
    await second.run(SCOPE, async (sealed, save) => { assert.deepEqual(sealed, bytes(1)); await save(bytes(2)); });
    assert.equal(physicalProbe(file).status, 0, "no provider-lifetime EXCLUSIVE lock is retained");
    await first.close(); await second.close();
    const next = sqliteFinalityGuardStore(new DatabaseSync(file));
    await next.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(2)));
    await next.run(SCOPE + ":other-genesis", async (sealed, save) => { assert.equal(sealed, null); await save(bytes(9)); });
    await next.close();
    const disk = new DatabaseSync(file);
    assert.equal(disk.prepare(`SELECT COUNT(*) AS count FROM ${TABLE}`).get()!["count"], 2);
    disk.close();
  });
});

test("real child process remains excluded throughout a proof section even after each durable COMMIT", async () => {
  await fixture(async (file) => {
    const first = sqliteFinalityGuardStore(new DatabaseSync(file)), second = sqliteFinalityGuardStore(new DatabaseSync(file));
    await first.run(SCOPE, async (_sealed, save) => {
      await save(bytes(1));
      const during = physicalProbe(file);
      assert.equal(during.error, undefined); assert.equal(during.status, 23, String(during.stderr));
      await assert.rejects(second.run(SCOPE, async () => assert.fail("no physical lease")), /in use/);
      await save(bytes(2));
      assert.equal(physicalProbe(file).status, 23, "multiple saveExact commits do not release the run lease");
    });
    await second.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(2)));
    assert.equal(physicalProbe(file).status, 0, "NORMAL plus completed read physically releases ownership");
    await first.close(); await second.close();
  });
});

test("durably saved opaque halt is not rolled back when the caller refuses a financial operation", async () => {
  await fixture(async (file) => {
    const store = sqliteFinalityGuardStore(new DatabaseSync(file));
    await assert.rejects(store.run(SCOPE, async (_sealed, save) => { await save(bytes(7)); throw new Error("genuine opaque halt already persisted"); }), /already persisted/);
    await store.close(); const reopened = sqliteFinalityGuardStore(new DatabaseSync(file));
    await reopened.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(7))); await reopened.close();
  });
});

test("a missing COMMIT never resolves saveExact and a failed write latches until disk reopen", async () => {
  await fixture(async (file) => {
    const database = new DatabaseSync(file); let noCommit = false, saving = false;
    const store = sqliteFinalityGuardStore(wrapper(database, (sql) => {
      if (sql === "BEGIN IMMEDIATE") saving = true;
      if (sql === "COMMIT" && saving) { saving = false; if (noCommit) return; }
      if (sql === "ROLLBACK") saving = false;
      return database.exec(sql);
    }));
    await store.run(SCOPE, async (_sealed, save) => save(bytes(1)));
    noCommit = true; let acknowledged = false;
    await assert.rejects(store.run(SCOPE, async (_sealed, save) => { await save(bytes(2)); acknowledged = true; }), /COMMIT/);
    assert.equal(acknowledged, false);
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/); await store.close();
    const reopened = sqliteFinalityGuardStore(new DatabaseSync(file));
    await reopened.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(1))); await reopened.close();
  });
});

test("ACK lost after a real COMMIT stays uncertain but reopen retains the exact physically committed state", async () => {
  await fixture(async (file) => {
    const database = new DatabaseSync(file); let lost = false, saving = false;
    const store = sqliteFinalityGuardStore(wrapper(database, (sql) => {
      if (sql === "BEGIN IMMEDIATE") saving = true;
      const wasSaveCommit = sql === "COMMIT" && saving;
      const value = database.exec(sql);
      if (wasSaveCommit) { saving = false; if (lost) throw new Error("durable COMMIT acknowledgement lost"); }
      if (sql === "ROLLBACK") saving = false;
      return value;
    }));
    await store.run(SCOPE, async (_sealed, save) => save(bytes(1))); lost = true;
    await assert.rejects(store.run(SCOPE, async (_sealed, save) => save(bytes(2))), /acknowledgement lost/);
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/); await store.close();
    const reopened = sqliteFinalityGuardStore(new DatabaseSync(file));
    await reopened.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(2))); await reopened.close();
  });
});

test("close waits for started work rather than releasing physical ownership on logical cancellation", async () => {
  await fixture(async (file) => {
    const store = sqliteFinalityGuardStore(new DatabaseSync(file));
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { entered = resolve; });
    const running = store.run(SCOPE, async (_sealed, save) => { await save(bytes(1)); entered(); await gate; await save(bytes(2)); });
    await started; const closing = store.close();
    await assert.rejects(store.run(SCOPE, async () => {}), /closed/);
    assert.equal(physicalProbe(file).status, 23); release(); await running; await closing;
    assert.equal(physicalProbe(file).status, 0);
    const next = sqliteFinalityGuardStore(new DatabaseSync(file));
    await next.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(2))); await next.close();
  });
});

test("native guard refuses in-memory, attached, active and unrelated financial connections", async () => {
  const memory = new DatabaseSync(":memory:"); assert.throws(() => sqliteFinalityGuardStore(memory), /disk/); memory.close();
  await fixture(async (file) => {
    const database = new DatabaseSync(file);
    database.exec("CREATE TABLE signed_payments(frame BLOB)"); const previous = database.prepare("PRAGMA synchronous").get();
    assert.throws(() => sqliteFinalityGuardStore(database), /financial|unrelated/);
    assert.deepEqual(database.prepare("PRAGMA synchronous").get(), previous);
    database.exec("DROP TABLE signed_payments;ATTACH ':memory:' AS other");
    assert.throws(() => sqliteFinalityGuardStore(database), /Attached/);
    database.exec("DETACH other;BEGIN"); assert.throws(() => sqliteFinalityGuardStore(database), /idle/);
    database.exec("ROLLBACK"); database.close();
  });
});

test("corrupt or changed opaque rows fail closed and are preserved for recovery", async () => {
  await fixture(async (file) => {
    const database = new DatabaseSync(file), store = sqliteFinalityGuardStore(database);
    await store.run(SCOPE, async (_sealed, save) => save(bytes(1)));
    database.prepare(`UPDATE ${TABLE} SET revision='0' WHERE scope=?`).run(SCOPE);
    await assert.rejects(store.run(SCOPE, async () => assert.fail("damaged is not absence")), /generation/);
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/); await store.close();
    const disk = new DatabaseSync(file); assert.equal(disk.prepare(`SELECT revision FROM ${TABLE} WHERE scope=?`).get(SCOPE)!["revision"], "0"); disk.close();
  });
});

test("a stale saved callback and mutable Buffer aliases cannot overwrite another account generation", async () => {
  await fixture(async (file) => {
    const store = sqliteFinalityGuardStore(new DatabaseSync(file)); let stale!: (bytes: Uint8Array) => Promise<void>;
    const input = Buffer.alloc(64, 7);
    await store.run(SCOPE, async (_sealed, save) => { stale = save; const committing = save(input); input.fill(9); await committing; });
    await store.run(SCOPE, async (sealed, save) => { assert.deepEqual(sealed, bytes(7)); await save(bytes(2)); });
    await assert.rejects(stale(bytes(3)), /no longer owns/);
    await store.run(SCOPE, async (sealed) => assert.deepEqual(sealed, bytes(2))); await store.close();
  });
});

test("a prepared-statement failure closes the transferred connection without retaining a process owner", async () => {
  await fixture(async (file) => {
    const database = new DatabaseSync(file); let physicallyClosed = false;
    const failing: FinalityGuardSqlite = {
      get isTransaction() { return database.isTransaction; },
      exec: (sql) => database.exec(sql),
      prepare: (sql) => { if (sql.startsWith("SELECT scope,format,revision,sealed")) throw new Error("injected prepare failure"); return database.prepare(sql); },
      close: () => { database.close(); physicallyClosed = true; },
    };
    assert.throws(() => sqliteFinalityGuardStore(failing), /prepare failure/);
    assert.equal(physicallyClosed, true);
    assert.equal(physicalProbe(file).status, 0);
    const reopened = sqliteFinalityGuardStore(new DatabaseSync(file));
    await reopened.run(SCOPE, async (sealed, save) => { assert.equal(sealed, null); await save(bytes(1)); });
    await reopened.close();
  });
});
