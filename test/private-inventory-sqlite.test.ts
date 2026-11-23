import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync} from "./support/sqlite.ts";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {sqlitePrivateInventoryStore} from "../src/wallet/private-inventory-sqlite.ts";
import type {PrivateScanSqlite} from "../src/wallet/private-local-sqlite.ts";

const hash=(index:number)=>index.toString(16).padStart(96,"0");
test("disk inventory collection resumes its exact durable roots and reclaims physical free pages",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"tenrai-inventory-"));
  const file=join(directory,"inventory.sqlite");let database=new DatabaseSync(file);
  try{
    let first=sqlitePrivateInventoryStore(database,"wallet:first");
    const second=sqlitePrivateInventoryStore(database,"wallet:second");
    const bytes=new Uint8Array(16_000).fill(7);
    for(let index=0;index<600;index++)await first.write(hash(index),bytes);
    await second.write(hash(1),bytes);
    assert.deepEqual(await first.usage(),{objects:"600",sealedBytes:"9600000",collecting:false});
    const roots=[{tree:1 as const,generation:hash(900),id:hash(0)}];const token=hash(901);
    await first.beginCollection(token,roots);
    await assert.rejects(first.sweepCollection(token),/unverified/);
    await first.markCollection(roots[0]!,[]);
    assert.equal(await first.sweepCollection(token),false);
    database.close();database=new DatabaseSync(file);
    first=sqlitePrivateInventoryStore(database,"wallet:first");
    await assert.rejects(first.beginCollection(token,[]),/roots changed/);
    await first.beginCollection(token,roots);
    let steps=0;
    while(!await first.sweepCollection(token)){assert.ok(++steps<10_000);}
    assert.deepEqual(await first.usage(),{objects:"1",sealedBytes:"16000",collecting:false});
    assert.deepEqual(await first.read(hash(0)),bytes);
    assert.equal(await first.read(hash(1)),null);
    assert.deepEqual(await sqlitePrivateInventoryStore(database,"wallet:second").read(hash(1)),bytes);
    assert.equal(database.prepare("PRAGMA freelist_count").get()?.freelist_count,0);
    await first.beginCollection(hash(902),[]);
    while(!await first.sweepCollection(hash(902))){}
    assert.equal((await first.usage()).objects,"0");
  }finally{database.close();await rm(directory,{recursive:true});}
});
test("failed ciphertext commits never acknowledge writes or alter durable accounting",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"tenrai-inventory-"));
  const database=new DatabaseSync(join(directory,"inventory.sqlite"));let refuse=false;
  const guarded:PrivateScanSqlite={
    prepare:(sql)=>database.prepare(sql),
    exec(sql){if(sql==="COMMIT"&&refuse)throw new Error("injected commit failure");database.exec(sql);},
  };
  try{
    const store=sqlitePrivateInventoryStore(guarded,"wallet:first");
    refuse=true;await assert.rejects(store.write(hash(1),new Uint8Array(100)),/commit failure/);
    assert.equal(await store.read(hash(1)),null);assert.equal((await store.usage()).objects,"0");
    refuse=false;await store.write(hash(1),new Uint8Array(100));
    await store.write(hash(1),new Uint8Array(100));
    await assert.rejects(store.write(hash(1),new Uint8Array(100).fill(1)),/immutable/);
    assert.equal((await store.usage()).objects,"1");
    await assert.rejects(store.write(hash(2),new Uint8Array(16_425)),/damaged/);
    store.close();await assert.rejects(store.read(hash(1)),/closed/);
  }finally{database.close();await rm(directory,{recursive:true});}
});
