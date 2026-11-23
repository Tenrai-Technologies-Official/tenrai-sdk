import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "./support/sqlite.ts";
import {sqliteOutcomeStore} from "../src/wallet/outcome-sqlite.ts";
import {OutcomeArchive} from "../src/wallet/unknown-outcome.ts";

const id=(index:number)=>index.toString(16).padStart(96,"0");
const sealed=(mark=7)=>new Uint8Array(80).fill(mark);
test("disk outcome identities page across reopen without loading their retained frames",async()=>{
  const root=await mkdtemp(join(tmpdir(),"tenrai-outcomes-"));const path=join(root,"outcomes.sqlite");
  let db=new DatabaseSync(path);
  try{
    let store=sqliteOutcomeStore(db,"chain:account");
    for(let index=1;index<=145;index++)await store.write("private",id(index),sealed(index));
    await store.write("public",id(1),sealed(19));
    const page=await store.page("private",undefined,128);assert.equal(page.ids.length,128);assert.equal(page.next,id(128));
    store.close?.();db.close();db=new DatabaseSync(path);store=sqliteOutcomeStore(db,"chain:account");
    const rest=await store.page("private",page.next!,128);assert.equal(rest.ids.length,17);assert.equal(rest.next,null);
    assert.equal((await store.read("private",id(1)))?.[0],1);assert.equal((await store.read("public",id(1)))?.[0],19);
    assert.equal(await store.read("private",id(146)),null);
    assert.equal(await sqliteOutcomeStore(db,"other:account").read("private",id(1)),null);
    await assert.rejects(store.page("private",undefined,129));await assert.rejects(store.read("private","bad"));
  }finally{db.close();await rm(root,{recursive:true,force:true});}
});

test("immutable outcome writes preserve original bytes on duplicate, conflict or physical SQLite busy",async()=>{
  const root=await mkdtemp(join(tmpdir(),"tenrai-outcomes-immutable-"));const path=join(root,"outcomes.sqlite");
  const db=new DatabaseSync(path);let other:DatabaseSync|undefined;
  try{
    const store=sqliteOutcomeStore(db,"chain:account");await store.write("public",id(1),sealed());await store.write("public",id(1),sealed());
    await assert.rejects(store.write("public",id(1),sealed(8)),/immutable/);assert.deepEqual(await store.read("public",id(1)),sealed());
    other=new DatabaseSync(path);other.exec("BEGIN IMMEDIATE");
    await assert.rejects(store.write("public",id(2),sealed()));other.exec("ROLLBACK");
    assert.equal(await store.read("public",id(2)),null);assert.deepEqual(await store.read("public",id(1)),sealed());
    await assert.rejects(store.write("public",id(2),new Uint8Array(5*1024*1024+1)));
  }finally{other?.close();db.close();await rm(root,{recursive:true,force:true});}
});

test("sealed outcome identity cannot be relabelled and missing/corrupt data is never a successful outcome",async()=>{
  const root=await mkdtemp(join(tmpdir(),"tenrai-outcomes-codec-"));const db=new DatabaseSync(join(root,"outcomes.sqlite"));
  try{
    const store=sqliteOutcomeStore(db,"chain:account");
    // Journal scheduling oracle only; actual account/chain AEAD is exercised by native/WASM tests.
    const archive=new OutcomeArchive(store,{seal:(_id,plain)=>plain.slice(),open:(_id,sealed)=>sealed.slice()});
    const anchor={height:101,cut_id:id(1),state_root:id(2),validator_set_id:id(3)};
    const read=(entry:unknown)=>{assert.ok(entry&&typeof entry==="object");return entry as {frameHex:string;validUntil:string};};
    const entry={frameHex:"f077",validUntil:"100"};
    await archive.retain("private",id(1),anchor,entry,read,(a,b)=>a.frameHex===b.frameHex);
    const before=await store.read("private",id(1));assert.ok(before);
    await store.write("private",id(2),before);
    await assert.rejects(archive.read("private",id(2),read),/identity/);
    await assert.rejects(archive.retain("private",id(1),anchor,{...entry,frameHex:"f078"},read,(a,b)=>a.frameHex===b.frameHex),/cannot be replaced/);
    const saved=await archive.read("private",id(1),read);assert.equal(saved?.outcome,"unknown");assert.equal(saved?.closedAt.height,101);
    assert.equal(await archive.read("private",id(3),read),null);
    await store.write("private",id(3),sealed());await assert.rejects(archive.read("private",id(3),read));
  }finally{db.close();await rm(root,{recursive:true,force:true});}
});
