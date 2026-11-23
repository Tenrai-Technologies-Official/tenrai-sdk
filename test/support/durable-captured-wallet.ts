import assert from "node:assert/strict";
import {DatabaseSync} from "./sqlite.ts";
import {dirname,join} from "node:path";
import type {PrivateNotesOptions} from "../../src/wallet/private-notes.ts";
import {sqliteOutcomeStore} from "../../src/wallet/outcome-sqlite.ts";
import {testDiskProvider} from "./disk-providers.ts";

const LIMIT=33*1024*1024;let next=0;
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((byte,index)=>byte===b[index]);
function disk(file:string){
  const db=new DatabaseSync(file);
  try{
    db.exec("PRAGMA busy_timeout=0;PRAGMA journal_mode=DELETE;PRAGMA synchronous=EXTRA;PRAGMA cache_size=-2048;PRAGMA mmap_size=0;PRAGMA max_page_count=65536");
    assert.equal(db.isTransaction,false);assert.equal(db.prepare("PRAGMA journal_mode").get()?.["journal_mode"],"delete");
    assert.equal(Number(db.prepare("PRAGMA synchronous").get()?.["synchronous"]),3);return db;
  }catch(error){db.close();throw error;}
}
/** Genuine-key component fixtures own real files and exact COMMIT ACKs; no memory monetary fallback. */
export async function durableCapturedOptions(chainId:string,genesisManifest:string):Promise<PrivateNotesOptions>{
  const namespace="captured-money-"+(++next);
  const outcomes=await testDiskProvider("captured-outcomes",database=>({store:sqliteOutcomeStore(database,namespace),
    close(){database.close();}}),owner=>owner.close());
  return testDiskProvider("captured-operations",database=>{
    const file=database.prepare("PRAGMA database_list").get()?.["file"];assert.ok(typeof file==="string"&&file.length>0);
    const directory=dirname(file),marks=disk(join(directory,"presence.sqlite"));let lease:DatabaseSync;
    try{lease=disk(join(directory,"lease.sqlite"));}catch(error){marks.close();throw error;}
    try{
    database.exec("PRAGMA journal_mode=DELETE;PRAGMA synchronous=EXTRA;PRAGMA cache_size=-2048;PRAGMA mmap_size=0;PRAGMA max_page_count=65536");
    assert.equal(Number(database.prepare("PRAGMA synchronous").get()?.["synchronous"]),3);
    database.exec("CREATE TABLE records(name TEXT PRIMARY KEY,sealed BLOB NOT NULL) WITHOUT ROWID");
    marks.exec("CREATE TABLE present(name TEXT PRIMARY KEY) WITHOUT ROWID");
    let owned=false,closed=false,uncertain=false;
    const open=()=>{if(!owned||closed||uncertain)throw new Error("The captured monetary journal is not safely owned");};
    function transaction(db:DatabaseSync,action:()=>void){
      open();db.exec("BEGIN IMMEDIATE");assert.equal(db.isTransaction,true);
      try{action();db.exec("COMMIT");assert.equal(db.isTransaction,false);}
      catch(error){uncertain=true;try{if(db.isTransaction)db.exec("ROLLBACK");}catch{}throw error;}
    }
    function read(name:string){
      open();const row=database.prepare("SELECT sealed FROM records WHERE name=?").get(name);
      if(!row){
        if(marks.prepare("SELECT 1 FROM present WHERE name=?").get(name))
          throw new Error("A previously committed captured original disappeared");
        return null;
      }
      const bytes=row["sealed"];assert.ok(bytes instanceof Uint8Array&&bytes.byteLength<=LIMIT);return new Uint8Array(bytes);
    }
    function mark(name:string){transaction(marks,()=>{marks.prepare("INSERT OR IGNORE INTO present VALUES(?)").run(name);});}
    function write(name:string,bytes:Uint8Array){
      open();assert.ok(bytes instanceof Uint8Array&&bytes.byteLength<=LIMIT);const exact=bytes.slice();
      transaction(database,()=>{database.prepare("INSERT INTO records VALUES(?,?) ON CONFLICT(name) DO UPDATE SET sealed=excluded.sealed").run(name,exact);});
      const saved=read(name);if(!saved||!same(saved,exact)){uncertain=true;throw new Error("Captured monetary COMMIT changed its original");}
      mark(name);
    }
    const options:PrivateNotesOptions={genesisManifest,store:{
      id:namespace,outcomes:outcomes.store,
      async acquireSendsLease(){
        if(owned||closed||uncertain)throw new Error("The captured monetary session is already owned or closed");
        lease.exec("BEGIN EXCLUSIVE");assert.equal(lease.isTransaction,true);owned=true;
        return {release(){if(owned){lease.exec("ROLLBACK");assert.equal(lease.isTransaction,false);owned=false;}}};
      },
      async read(name){return read(name);},async write(name,bytes){write(name,bytes);},
    },publicTransfers:{chainId,
      async read(){return read("public");},async write(bytes){write("public",bytes);},
      async checkAbsent(){open();if(marks.prepare("SELECT 1 FROM present WHERE name='public'").get())throw new Error("A retained public original disappeared");},
      async markPresent(){mark("public");},
    }};
    return {options,close(){
      if(closed)return;if(owned){lease.exec("ROLLBACK");assert.equal(lease.isTransaction,false);owned=false;}
      lease.close();marks.close();database.close();closed=true;
    }};
    }catch(error){lease.close();marks.close();throw error;}
  },owner=>owner.close()).then(owner=>owner.options);
}
