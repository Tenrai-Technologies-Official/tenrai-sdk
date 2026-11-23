import assert from "node:assert/strict";
import {test} from "node:test";
import {PrivateSends,type PrivateSend,type PrivateSendEvidence} from "../src/wallet/private-sends.ts";
import {encodeSavedSends,openSavedSends} from "../src/wallet/private-send-records.ts";
import {UnknownOutcomeError,type OutcomeAnchor} from "../src/wallet/unknown-outcome.ts";
import type {OutcomeDomain,OutcomeStore} from "../src/wallet/outcome-store.ts";
import type {PrivateNotesStore} from "../src/wallet/private-notes.ts";
import type {TenraiClient} from "../src/client.ts";

const id=(value:number)=>value.toString(16).padStart(96,"0");
const anchor=(height=1000):OutcomeAnchor=>({height,cut_id:id(1),state_root:id(2),validator_set_id:id(3)});
const sealer={sealSends:(plain:Uint8Array)=>plain.slice(),openSends:(sealed:Uint8Array)=>sealed.slice()};
function entry(index=1):PrivateSend{
  return {digest:id(index),kind:"transfer",route:"transfers",amountAtoms:"10",feeAtoms:"1",validUntil:100,
    sources:[index*2,index*2+1],inputs:[],to:null,stage:"needs_review",time:1,ownNoteCommitments:[id(index+1000)],frameHex:"f077"};
}
function memoryOutcomes(){
  const rows=new Map<string,Uint8Array>();let fail=false;let committed=()=>{};
  const key=(kind:OutcomeDomain,digest:string)=>kind+":"+digest;
  const store:OutcomeStore={
    async read(kind,digest){return rows.get(key(kind,digest))?.slice()??null;},
    async write(kind,digest,sealed){
      if(fail)throw new Error("outcome disk failure");
      const old=rows.get(key(kind,digest));if(old)assert.deepEqual(old,sealed);
      rows.set(key(kind,digest),sealed.slice());committed();
    },
    async page(kind,after,limit=128){
      if(limit<1||limit>128)throw new Error("page bound");
      const prefix=kind+":";const ids=[...rows.keys()].filter((key)=>key.startsWith(prefix)).map((key)=>key.slice(prefix.length)).filter((id)=>after===undefined||id>after).sort();
      return {ids:ids.slice(0,limit),next:ids.length>limit?ids[limit-1]!:null};
    },
  };
  return {store,rows,fail:(value:boolean)=>{fail=value;},onCommit:(work:()=>void)=>{committed=work;}};
}
/** A proof oracle isolates journal ordering. Core/WASM tests cover genuine QC/state verification. */
async function fixture(count=1){
  const outcomes=memoryOutcomes();const entries=Array.from({length:count},(_,index)=>entry(index+1));
  let saved=encodeSavedSends({version:1,entries,done:[],nextLeaf:"0",expected:entries.flatMap((entry)=>entry.ownNoteCommitments.map((id)=>({id,finalizedHeight:null,closedAtHeight:null})))});
  let fail=false;let head=anchor();let covered=true;let allUnspent=false;let posts=0;let duringCoverage=()=>{};
  const store:PrivateNotesStore={id:"unknown-test",outcomes:outcomes.store,async read(){return saved.slice();},async write(_name,bytes){if(fail)throw new Error("active journal failure");saved=bytes.slice();}};
  const evidence:PrivateSendEvidence={ assertFinality:async()=>{},validate:()=>{},pending:()=>undefined,snapshot:()=>({height:head.height,anchor:{...head}}),sourcesUnspent:()=>false,inputsUnspent:async()=>false,
    execution:async()=>{throw new Error("old receipt not held");},sourceCoverage:async()=>{if(!covered)throw new Error("incomplete source coverage");const result={anchor:{...head},allUnspent};duringCoverage();return result;}};
  const client={privateTransfers:{statement:async()=>({height:null}),submitTransfer:async()=>{posts++;return {id:id(1)};}}} as unknown as TenraiClient;
  const reopen=async()=>{const sends=await PrivateSends.open(client,store,sealer);sends.useEvidence(evidence);return sends;};
  return {outcomes,evidence,store,reopen,sends:await reopen(),saved:()=>openSavedSends(saved,sealer.openSends),
    fail:(value:boolean)=>{fail=value;},head:(value:OutcomeAnchor)=>{head=value;},covered:(value:boolean)=>{covered=value;},unspent:()=>{allUnspent=true;},
    duringCoverage:(work:()=>void)=>{duringCoverage=work;},posts:()=>posts};
}

test("old missing receipts close 64 active holds as UNKNOWN without inventing execution or retrying",async()=>{
  const c=await fixture(64);const results=await c.sends.check(1000);
  assert.equal(results.length,64);assert.ok(results.every((row)=>row.outcome==="unknown"));
  assert.equal(c.sends.list().length,0);assert.equal(c.sends.recent().length,0);assert.equal(c.posts(),0);
  assert.equal(c.outcomes.rows.size,64);assert.equal((await c.sends.unknownPage(undefined,128)).ids.length,64);
  assert.ok(c.saved().expected.every((row)=>row.finalizedHeight===null&&row.closedAtHeight===1000));
  const again=await c.reopen();assert.equal(again.list().length,0);
  const outcome=await again.unknown(id(1));assert.equal(outcome?.entry.frameHex,"f077");assert.equal(outcome?.closedAt.height,1000);
  await assert.rejects(again.send(entry()),UnknownOutcomeError);assert.equal(c.posts(),0);
  await again.finishNoteArrivals("0",999);assert.equal(c.saved().expected.length,64);
  await again.finishNoteArrivals("0",1000);assert.equal(c.saved().expected.length,0);
});

test("404 and signed expiry alone never release a hold; equality and changed current coverage remain active",async()=>{
  const c=await fixture();c.covered(false);await c.sends.check(1000);assert.equal(c.sends.list().length,1);assert.equal(c.outcomes.rows.size,0);
  c.covered(true);c.head(anchor(100));await c.sends.check(100);assert.equal(c.sends.list().length,1);
  c.head(anchor());c.duringCoverage(()=>c.head(anchor(1001)));await c.sends.check(1000);assert.equal(c.sends.list().length,1);assert.equal(c.outcomes.rows.size,0);
});

test("durable ambiguous fence precedes active deletion and survives a crash between the two commits",async()=>{
  const c=await fixture();c.fail(true);
  await assert.rejects(c.sends.check(1000),/active journal failure/);
  assert.equal(c.outcomes.rows.size,1);assert.equal(c.saved().entries.length,1);
  c.fail(false);const again=await c.reopen();const results=await again.check(1000);
  assert.equal(results[0]?.outcome,"unknown");assert.equal(again.list().length,0);assert.equal(c.outcomes.rows.size,1);
  await assert.rejects(again.send(entry()),UnknownOutcomeError);
});

test("uncertain archive write and a changed head after its commit keep the original active frame",async()=>{
  const failed=await fixture();failed.outcomes.fail(true);
  await assert.rejects(failed.sends.check(1000),/outcome disk failure/);assert.equal(failed.saved().entries[0]?.frameHex,"f077");
  const changed=await fixture();changed.outcomes.onCommit(()=>changed.head(anchor(1001)));
  assert.deepEqual(await changed.sends.check(1000),[]);assert.equal(changed.sends.list().length,1);assert.equal(changed.outcomes.rows.size,1);
  changed.outcomes.onCommit(()=>{});assert.equal((await changed.sends.check(1001))[0]?.outcome,"unknown");
});

test("positive unused coverage produces unused expiry, while a corrupted retained fence never frees active holds",async()=>{
  const unused=await fixture();unused.unspent();assert.equal((await unused.sends.check(1000))[0]?.outcome,"expired");assert.equal(unused.outcomes.rows.size,0);
  const corrupt=await fixture();corrupt.outcomes.rows.set("private:"+id(1),new TextEncoder().encode("x".repeat(80)));
  await assert.rejects(corrupt.sends.check(1000));assert.equal(corrupt.saved().entries.length,1);
});


test("missing durable outcomes cannot bypass a prior ambiguity fence before a fresh POST", async () => {
  let writes = 0, posts = 0;
  const client = { privateTransfers: { submitTransfer: async () => { posts++; return { id: id(1) }; } } } as unknown as TenraiClient;
  const store: PrivateNotesStore = { id: "missing-outcomes", read: async () => null, write: async () => { writes++; } };
  const sends = await PrivateSends.open(client, store, sealer);
  const source = await fixture();
  sends.useEvidence(source.evidence);
  await assert.rejects(sends.send(entry()), /durable outcome store/);
  assert.equal(writes, 0);
  assert.equal(posts, 0);
  assert.equal(sends.list().length, 0);
});
