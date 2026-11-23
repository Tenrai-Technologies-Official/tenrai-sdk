import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "./support/sqlite.ts";
import { webcrypto } from "node:crypto";
import test from "node:test";
import { sqlitePublicCoinStore } from "../src/wallet/public-coin-sqlite.ts";
import { publicCoinCursor } from "../src/wallet/public-coin-store.ts";
import type { PublicAmountCursor, PublicCoin, PublicCoinDiskOptions, PublicCoinSqlite, PublicCoinStore } from "../src/wallet/public-coin-store.ts";

globalThis.crypto ??= webcrypto as unknown as Crypto;

function disk(database: PublicCoinSqlite, scope: string, options: PublicCoinDiskOptions = {maxCoins:1_000_000}): Promise<PublicCoinStore> {
  return sqlitePublicCoinStore(database,scope,options);
}
function coin(index: number, amount = BigInt(index+1)): PublicCoin {
  return { address:index%2?"t1alpha":"t1beta",transactionId:index.toString(16).padStart(96,"0"),outputIndex:index%7,amount,height:index };
}
async function fixture(work: (path: string) => Promise<void>): Promise<void> {
  const directory=await mkdtemp(join(tmpdir(),"tenrai-public-coins-"));
  try { await work(join(directory,"cache.sqlite")); } finally { await rm(directory,{recursive:true,force:true}); }
}
async function fill(store: PublicCoinStore, rows: PublicCoin[]): Promise<void> {
  for(let at=0;at<rows.length;at+=256)await store.putPage(rows.slice(at,at+256));
}
test("dedicated SQLite cache pages an actual database beyond a RAM page and exact u128 amount ties",async()=>{
  await fixture(async(path)=>{
    const database=new DatabaseSync(path),store=await disk(database,"chain:account");
    const rows=Array.from({length:2049},(_,i)=>coin(i,BigInt(i%71+1)*10n**30n));rows[1000]!.amount=(1n<<128n)-1n;
    await fill(store,rows);const result:PublicCoin[]=[];let after:string|undefined;
    do {const page=await store.page({after,limit:37});assert.ok(page.coins.length<=37);result.push(...page.coins);after=page.nextAfter??undefined;}while(after);
    assert.deepEqual(result.map(publicCoinCursor),rows.map(publicCoinCursor).sort());
    const ordered:PublicCoin[]=[];let cursor: PublicAmountCursor | undefined;
    do {const page=await store.largestPage({after:cursor,limit:29});ordered.push(...page.coins);cursor=page.nextAfter??undefined;}while(cursor);
    const expected=[...rows].sort((a,b)=>a.amount>b.amount?-1:a.amount<b.amount?1:publicCoinCursor(a)<publicCoinCursor(b)?-1:1);
    assert.deepEqual(ordered,expected);
    const perAddress:PublicCoin[]=[];let addressCursor: PublicAmountCursor | undefined;
    do {const page=await store.largestPage({address:"t1alpha",after:addressCursor,limit:31});perAddress.push(...page.coins);addressCursor=page.nextAfter??undefined;}while(addressCursor);
    assert.deepEqual(perAddress,expected.filter((row)=>row.address==="t1alpha"));
    await store.close();
    const verify=new DatabaseSync(path);
    assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM tenrai_public_coin_cache").get()!["count"],0);
    verify.close();
  });
});
test("actual SQLite write lease refuses another process connection until close and then rebuilds fresh",async()=>{
  await fixture(async(path)=>{
    const first=await disk(new DatabaseSync(path),"chain:account");await first.putPage([coin(1)]);
    await assert.rejects(disk(new DatabaseSync(path),"chain:account"),/locked|busy/i);
    assert.deepEqual(await first.get(publicCoinCursor(coin(1))),coin(1));await first.close();
    const reopened=await disk(new DatabaseSync(path),"chain:account");assert.equal(await reopened.get(publicCoinCursor(coin(1))),null);await reopened.close();
  });
});
test("SQLite cache budget never silently truncates holdings or reuses capacity for duplicate keys",async()=>{
  await fixture(async(path)=>{
    const store=await disk(new DatabaseSync(path),"chain:account",{maxCoins:3});
    await store.putPage([coin(0),coin(1)]);await store.putPage([coin(0)]);
    await store.removePage([publicCoinCursor(coin(1))]);await store.putPage([coin(2),coin(3)]);
    await assert.rejects(store.putPage([coin(4)]),/budget/);await assert.rejects(store.page(),/incomplete/);await store.close();
    const next=await disk(new DatabaseSync(path),"chain:account",{maxCoins:3});
    await next.putPage([coin(0),coin(1),coin(2)]);await next.clearAddress("t1alpha");await next.putPage([coin(3)]);
    assert.equal((await next.page()).coins.length,3);await next.close();
  });
});
test("SQLite cache detects changed immutable facts and corrupted amount indexes before selection",async()=>{
  await fixture(async(path)=>{
    const database=new DatabaseSync(path),store=await disk(database,"chain:account");
    await store.putPage([coin(1)]);await assert.rejects(store.putPage([{...coin(1),amount:99n}]),/immutable/);
    await assert.rejects(store.largestPage(),/incomplete/);await store.close();
    const nextDb=new DatabaseSync(path),next=await disk(nextDb,"chain:account");await next.putPage([coin(1)]);
    nextDb.prepare("UPDATE tenrai_public_coin_cache SET inverse_amount=?").run("0".repeat(32));
    await assert.rejects(next.get(publicCoinCursor(coin(1))),/indexes/);await assert.rejects(next.page(),/incomplete/);await next.close();
  });
});
test("SQLite cache refuses a financial journal before changing connection settings or closing it",async()=>{
  await fixture(async(path)=>{
    const database=new DatabaseSync(path);database.exec("CREATE TABLE financial_journal(frame TEXT);INSERT INTO financial_journal VALUES('original-signed-frame')");
    const before=database.prepare("PRAGMA cache_size").get();
    await assert.rejects(disk(database,"chain:account"),/financial|unrelated/);
    assert.equal(database.prepare("SELECT frame FROM financial_journal").get()!["frame"],"original-signed-frame");
    assert.deepEqual(database.prepare("PRAGMA cache_size").get(),before);database.close();
  });
});
test("SQLite cache rejects in-memory and attached databases rather than alter unrelated owners",async()=>{
  const memory=new DatabaseSync(":memory:");await assert.rejects(disk(memory,"scope"),/disk/);assert.ok(memory.prepare("SELECT 1").get());memory.close();
  await fixture(async(path)=>{
    const database=new DatabaseSync(path);database.exec("ATTACH ':memory:' AS unrelated");
    await assert.rejects(disk(database,"scope"),/Attached/);assert.ok(database.prepare("SELECT 1").get());database.close();
  });
});
test("actual process exit rolls back the disposable generation without retaining phantom holdings",async()=>{
  await fixture(async(path)=>{
    const initialized=await disk(new DatabaseSync(path),"chain:account");await initialized.close();
    const code=`import {DatabaseSync} from 'node:sqlite';const d=new DatabaseSync(process.argv[1]);d.exec("BEGIN IMMEDIATE");d.prepare("INSERT INTO tenrai_public_coin_cache VALUES(?,?,?,?,?,?,?,?,?)").run('chain:account','ab'.repeat(16),'0'.repeat(104),'t1alpha','0'.repeat(96),0,'1',0,'f'.repeat(31)+'e');process.exit(0);`;
    const child=spawnSync(process.execPath,["--input-type=module","-e",code,path],{encoding:"utf8",timeout:10_000});
    assert.equal(child.error,undefined);assert.equal(child.status,0,child.stderr);
    const database=new DatabaseSync(path),reopened=await disk(database,"chain:account");
    assert.equal((await reopened.page()).coins.length,0);assert.equal(database.prepare("SELECT COUNT(*) AS count FROM tenrai_public_coin_cache").get()!["count"],0);await reopened.close();
  });
});
test("SQLite cache validates scalar bounds before accepting a row",async()=>{
  await fixture(async(path)=>{
    const store=await disk(new DatabaseSync(path),"scope");await assert.rejects(store.putPage([{...coin(1),amount:1n<<128n}]),/amount/);
    await assert.rejects(store.page(),/incomplete/);await store.close();
  });
});


test("disk cache requires an explicit capacity instead of a hidden browser row default",async()=>{
  await fixture(async(path)=>{
    const database=new DatabaseSync(path);
    await assert.rejects(sqlitePublicCoinStore(database,"scope",undefined as unknown as PublicCoinDiskOptions),/explicit.*budget/);
    assert.ok(database.prepare("SELECT 1").get());database.close();
  });
});
test("disk cache accepts an explicit ninety-day mining inventory budget above the former hard cap",async()=>{
  await fixture(async(path)=>{
    const store=await sqlitePublicCoinStore(new DatabaseSync(path),"mining-account",{maxCoins:388_800_000});
    await store.putPage([coin(1)]);assert.deepEqual(await store.get(publicCoinCursor(coin(1))),coin(1));await store.close();
  });
});
