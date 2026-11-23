import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "./support/sqlite.ts";
import { sqlitePrivateLocalScanStore, type PrivateScanSqlite } from "../src/wallet/private-local-sqlite.ts";

test("disk SQLite encrypted scratch survives restart and cleanup preserves another account", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tenrai-private-pages-"));
  const file = join(directory, "recovery.sqlite");
  const generation = "ab".repeat(48);
  const bytes = new Uint8Array(64).fill(7);
  let database = new DatabaseSync(file);
  try {
    const first = sqlitePrivateLocalScanStore(database, "wallet:first");
    const second = sqlitePrivateLocalScanStore(database, "wallet:second");
    await first.write(generation, "1-0-0", bytes);
    await second.write(generation, "1-0-0", new Uint8Array(64).fill(9));
    database.close();
    database = new DatabaseSync(file);
    const reopened = sqlitePrivateLocalScanStore(database, "wallet:first");
    assert.deepEqual(await reopened.read(generation, "1-0-0"), bytes);
    await reopened.clearRecovery();
    assert.equal(await reopened.read(generation, "1-0-0"), null);
    const other = sqlitePrivateLocalScanStore(database, "wallet:second");
    assert.deepEqual(await other.read(generation, "1-0-0"), new Uint8Array(64).fill(9));
    await assert.rejects(other.write(generation, "1-0-0", new Uint8Array(20_000)));
    await assert.rejects(other.read("../outside", "1-0-0"));
    await assert.rejects(other.read(generation, "1-0-18446744073709551616"));
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
});

test("a failed SQLite commit is rolled back and never acknowledges a candidate page", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tenrai-private-pages-"));
  const database = new DatabaseSync(join(directory, "recovery.sqlite"));
  let refuseCommit = false;
  const guarded: PrivateScanSqlite = {
    prepare: (sql) => database.prepare(sql),
    exec(sql) {
      if (sql === "COMMIT" && refuseCommit) throw new Error("injected commit failure");
      return database.exec(sql);
    },
  };
  try {
    const store = sqlitePrivateLocalScanStore(guarded, "wallet:first");
    refuseCommit = true;
    await assert.rejects(store.write("ab".repeat(48), "1-0-0", new Uint8Array(64)), /commit failure/);
    assert.equal(await store.read("ab".repeat(48), "1-0-0"), null);
    refuseCommit = false;
    await store.write("ab".repeat(48), "1-0-0", new Uint8Array(64));
    await store.clearRecovery();
  } finally {
    database.close();
    await rm(directory, { recursive: true });
  }
  const memory = new DatabaseSync(":memory:");
  try { assert.throws(() => sqlitePrivateLocalScanStore(memory, "wallet:first"), /disk database/); }
  finally { memory.close(); }
});
