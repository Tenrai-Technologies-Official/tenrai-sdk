import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "./support/sqlite.ts";
import {spawnSync} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {sqlitePersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-sqlite.ts";
import type {FinalityGuardSqlite} from "../src/wallet/finality-guard-store.ts";
import type {PublicCoinCheckpointCodec,PersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-types.ts";
import {coinCheckpointCodec,coin,key} from "./support/public-coin-persistent-codec.mjs";

const SCOPE="wallet:"+"ab".repeat(48)+":chain:"+"12".repeat(48)+":genesis:"+"34".repeat(48)+":account:9";
const codec=coinCheckpointCodec(SCOPE) as PublicCoinCheckpointCodec,INITIAL="{\"phase\":\"base\",\"ready\":false}";
async function fixture(work:(file:string)=>Promise<void>):Promise<void>{const path=await mkdtemp(join(tmpdir(),"tenrai-persistent-coins-"));
try{await work(join(path,"coins.sqlite"));
}finally{await rm(path,{recursive:true,force:true});
}}
async function opened(file:string,database:FinalityGuardSqlite=new DatabaseSync(file)):Promise<PersistentPublicCoinStore>{const store=await sqlitePersistentPublicCoinStore(database,SCOPE,{maxCoins:10_000_000});
if(await store.recover(codec)===null)await store.reset(INITIAL,codec);
return store;
}
function probe(file:string){const source="import{DatabaseSync}from'node:sqlite';let d;try{d=new DatabaseSync(process.argv[1]);d.exec('PRAGMA busy_timeout=0;BEGIN EXCLUSIVE;COMMIT');}catch(e){console.error(String(e));process.exitCode=23;}finally{d?.close();}";
return spawnSync(process.execPath,["--input-type=module","-e",source,file],{encoding:"utf8",timeout:10_000});
}

test("actual disk reopens an incomplete page checkpoint and continues without replaying its1025 stored rows",async()=>{
  await fixture(async(file)=>{
    const store=await opened(file);for(let at=0;at<1025;at+=256)await store.commitPage(Array.from({length:Math.min(256,1025-at)},(_,i)=>({kind:"put" as const,coin:coin(at+i)})),JSON.stringify({phase:"base",after:Math.min(at+255,1024),ready:false}),codec);
    const checkpoint=await store.recover(codec);await store.close();
    const next=await opened(file);assert.deepEqual(await next.recover(codec),checkpoint);assert.equal(checkpoint!.coinCount,1025);assert.deepEqual(await next.get(key(coin(1024))),coin(1024));
    const final=await next.commitPage([{kind:"put",coin:coin(1025)}],"{\"phase\":\"forward\",\"target\":900,\"ready\":false}",codec);
    assert.equal(final.coinCount,1026);await next.close();const disk=new DatabaseSync(file);assert.equal(disk.prepare("SELECT COUNT(*) AS count FROM coin_persistent_rows_v1").get()!["count"],1026);disk.close();
  });
});
test("actual child process remains excluded after each durable page and can own the file only after close",async()=>{
  await fixture(async(file)=>{
    const store=await opened(file);await store.commitPage([{kind:"put",coin:coin(1)}],INITIAL,codec);
    const blocked=probe(file);assert.equal(blocked.error,undefined);assert.equal(blocked.status,23,blocked.stderr);
    await store.commitPage([{kind:"put",coin:coin(2)}],INITIAL,codec);assert.equal(probe(file).status,23);await store.close();assert.equal(probe(file).status,0);
    const next=await opened(file);assert.equal((await next.recover(codec))!.coinCount,2);await next.close();
  });
});
test("actual abrupt process exit preserves a FULL page commit and releases its real file owner",async()=>{
  await fixture(async(file)=>{
    const initial=await opened(file);await initial.close();
    const product=new URL("../src/wallet/public-coin-persistent-sqlite.ts",import.meta.url).href,helper=new URL("./support/public-coin-persistent-codec.mjs",import.meta.url).href;
    const source=`import{DatabaseSync}from'node:sqlite';import{webcrypto}from'node:crypto';globalThis.crypto??=webcrypto;const{sqlitePersistentPublicCoinStore}=await import(process.argv[2]);const{coinCheckpointCodec,coin}=await import(process.argv[3]);const s=await sqlitePersistentPublicCoinStore(new DatabaseSync(process.argv[1]),process.argv[4],{maxCoins:10000});const c=coinCheckpointCodec(process.argv[4]);await s.recover(c);await s.commitPage([{kind:'put',coin:coin(77)}],'{"phase":"base","after":77,"ready":false}',c);process.exit(0);`;
    const child=spawnSync(process.execPath,["--input-type=module","-e",source,file,product,helper,SCOPE],{encoding:"utf8",timeout:30_000});
    assert.equal(child.error,undefined);assert.equal(child.status,0,child.stderr);
    const next=await opened(file),checkpoint=await next.recover(codec);assert.equal(checkpoint!.progress,"{\"phase\":\"base\",\"after\":77,\"ready\":false}");assert.deepEqual(await next.get(key(coin(77))),coin(77));await next.close();
  });
});
test("an invalid foreign removal rolls back earlier row writes, all tree nodes and its bookmark",async()=>{
  await fixture(async(file)=>{
    const store=await opened(file),before=await store.commitPage([{kind:"put",coin:coin(1)}],INITIAL,codec);
    await assert.rejects(store.commitPage([{kind:"put",coin:coin(2)},{kind:"remove",key:key(coin(1)),address:"t1foreign"}],"{\"ready\":true}",codec),/foreign/);await store.close();
    const next=await opened(file);assert.deepEqual(await next.recover(codec),before);assert.equal(await next.get(key(coin(2))),null);await next.close();
  });
});
test("missing COMMIT and lost ACK distinguish rollback from physically retained but uncertain progress",async()=>{
  for(const mode of ["missing","lost"]){await fixture(async(file)=>{
    const database=new DatabaseSync(file);let inject=false,saving=false;
    const wrapper:FinalityGuardSqlite={get isTransaction(){return database.isTransaction;},prepare:(sql)=>database.prepare(sql),close:()=>database.close(),exec(sql){
      if(sql==="BEGIN IMMEDIATE")saving=true;
      const target=sql==="COMMIT"&&saving;
      if(target){saving=false;if(inject&&mode==="missing")return;}
      const result=database.exec(sql);if(sql==="ROLLBACK")saving=false;if(target&&inject&&mode==="lost")throw new Error("physical coin commit ACK lost");return result;
    }};
    const store=await opened(file,wrapper);const before=await store.commitPage([{kind:"put",coin:coin(1)}],INITIAL,codec);inject=true;
    await assert.rejects(store.commitPage([{kind:"put",coin:coin(2)}],"{\"after\":2}",codec),/COMMIT|ACK lost/);await assert.rejects(store.page(),/incomplete/);await store.close();
    const next=await opened(file),checkpoint=await next.recover(codec);assert.equal(checkpoint!.coinCount,mode==="missing"?before.coinCount:2);assert.equal(checkpoint!.progress,mode==="missing"?before.progress:"{\"after\":2}");await next.close();
  });}
});
test("reopen verifies all disk rows and hash nodes before allowing any complete generation read",async()=>{
  for(const corrupt of ["row","node","sealed"]){await fixture(async(file)=>{
    const store=await opened(file);await store.commitPage([{kind:"put",coin:coin(1)}],INITIAL,codec);await store.close();
    const disk=new DatabaseSync(file);
    if(corrupt==="row"){const record=disk.prepare("SELECT payload FROM coin_persistent_rows_v1 LIMIT 1").get()!;const row=JSON.parse(record["payload"] as string);row.amount="99";disk.prepare("UPDATE coin_persistent_rows_v1 SET payload=?").run(JSON.stringify(row));}
    if(corrupt==="node")disk.exec("DELETE FROM coin_persistent_nodes_v1 WHERE node_key=(SELECT node_key FROM coin_persistent_nodes_v1 LIMIT 1)");
    if(corrupt==="sealed")disk.prepare("UPDATE coin_persistent_meta_v1 SET sealed=?").run(new Uint8Array(64));disk.close();
    const next=await sqlitePersistentPublicCoinStore(new DatabaseSync(file),SCOPE,{maxCoins:10000});await assert.rejects(next.recover(codec));await assert.rejects(next.page(),/incomplete/);await next.close();
  });}
});
test("actual hot SQL returns only the affected coin bucket rather than all4097 holdings",async()=>{
  await fixture(async(file)=>{
    const database=new DatabaseSync(file);let scanned=0;
    const wrapper:FinalityGuardSqlite={get isTransaction(){return database.isTransaction;},exec:(sql)=>database.exec(sql),close:()=>database.close(),prepare(sql){const statement=database.prepare(sql);return {get:(...args)=>statement.get(...args),run:(...args)=>statement.run(...args),all(...args){const rows=statement.all(...args);if(sql.includes("ORDER BY bucket,coin_key"))scanned+=rows.length;return rows;}};}};
    const store=await opened(file,wrapper);for(let at=0;at<4097;at+=256)await store.commitPage(Array.from({length:Math.min(256,4097-at)},(_,i)=>({kind:"put" as const,coin:coin(at+i)})),INITIAL,codec);
    scanned=0;await store.commitPage([{kind:"remove",key:key(coin(2048)),address:coin(2048).address}],"{\"height\":99}",codec);assert.ok(scanned<64,"SQL result rows must stay local to affected bucket");await store.close();
  });
});
test("dedicated persistent provider refuses financial/memory/attached files and does not change financial pragmas",async()=>{
  const memory=new DatabaseSync(":memory:");await assert.rejects(sqlitePersistentPublicCoinStore(memory,SCOPE,{maxCoins:1000}),/disk/);memory.close();
  await fixture(async(file)=>{
    const database=new DatabaseSync(file);database.exec("CREATE TABLE original_frames(wire BLOB)");const previous=database.prepare("PRAGMA synchronous").get();await assert.rejects(sqlitePersistentPublicCoinStore(database,SCOPE,{maxCoins:1000}),/financial|unrelated/);assert.deepEqual(database.prepare("PRAGMA synchronous").get(),previous);database.exec("DROP TABLE original_frames;ATTACH ':memory:' AS other");await assert.rejects(sqlitePersistentPublicCoinStore(database,SCOPE,{maxCoins:1000}),/Attached/);database.close();
  });
});

test("another wrapper around the same actual disk connection cannot acquire a second lifetime owner",async()=>{
  await fixture(async(file)=>{
    const database=new DatabaseSync(file),store=await opened(file,database);
    const alias:FinalityGuardSqlite={get isTransaction(){return database.isTransaction;},exec:(sql)=>database.exec(sql),prepare:(sql)=>database.prepare(sql),close:()=>database.close()};
    await assert.rejects(sqlitePersistentPublicCoinStore(alias,SCOPE,{maxCoins:1000}),/already owned/);
    await store.commitPage([{kind:"put",coin:coin(1)}],INITIAL,codec);
    assert.deepEqual(await store.get(key(coin(1))),coin(1));await store.close();
  });
});
