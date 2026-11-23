import assert from "node:assert/strict";
import test from "node:test";
import {attachFinalityGuard,withFinalityProof,closeFinalityGuard} from "../src/wallet/finality-guard.ts";
import type {Bindings} from "../src/wallet/runtime.ts";
import type {FinalityGuardStore} from "../src/wallet/finality-guard-store.ts";
function fixture(){
  let saved:Uint8Array|null=null,dirty=false,halted=false,generation=0,ack=0,failWrite=false;
  const events:string[]=[];const seal=()=>{const bytes=new Uint8Array(40);bytes[0]=generation;bytes[1]=Number(halted);return bytes;};
  const root={finalityScope:()=>"same-wallet-chain-genesis",restoreFinalityState(_n:unknown,_m:unknown,bytes:Uint8Array){
      generation=Math.max(generation,bytes[0]!);halted||=bytes[1]===1;events.push("restore");
    },finalityDirty:()=>dirty,finalityHalted:()=>halted,finalityHeight:()=>9n,assertFinalitySafe(){if(dirty||halted)throw new Error("not safe");},sealFinalityState:seal,
    acknowledgeFinalityState(_n:unknown,_m:unknown,exact:Uint8Array){assert.deepEqual(exact,saved);assert.equal(saved?.[0],generation);dirty=false;ack++;events.push("ack");},
  } as unknown as InstanceType<Bindings["WalletRoot"]>;
  let tail=Promise.resolve();
  const store:FinalityGuardStore={run<T>(_scope:string,work:(old:Uint8Array|null,save:(bytes:Uint8Array)=>Promise<void>)=>Promise<T>){
    const run=tail.then(()=>work(saved?.slice()??null,async exact=>{events.push("write");saved=exact.slice();if(failWrite)throw new Error("uncertain write");}));
    tail=run.then(()=>{},()=>{});return run;
  },close(){}};
  attachFinalityGuard(root,store);
  return {root,store,events,verify(conflict=false){dirty=true;generation++;halted||=conflict;events.push("verify");if(conflict)throw new Error("genuine conflict");},
    fail:()=>{failWrite=true;},ack:()=>ack,sealed:()=>saved};
}
test("verified generations are saved and exactly ACKed before money continuation",async()=>{
  const f=fixture();await withFinalityProof(f.root,"development",undefined,()=>f.verify());
  assert.deepEqual(f.events,["verify","write","ack"]);assert.equal(f.ack(),1);
  await closeFinalityGuard(f.root);
});
test("a genuinely verified conflict is durably ACKed even though its operation refuses",async()=>{
  const f=fixture();await assert.rejects(withFinalityProof(f.root,"development",undefined,()=>f.verify(true)),/quorum conflict/);
  assert.equal(f.sealed()?.[1],1);assert.equal(f.ack(),1);
  let called=false;await assert.rejects(withFinalityProof(f.root,"development",undefined,()=>{called=true;}),/quorum conflict/);
  assert.equal(called,false);await closeFinalityGuard(f.root);
});
test("malformed evidence never invents a halt and an uncertain store never publishes an ACK",async()=>{
  const malformed=fixture();await assert.rejects(withFinalityProof(malformed.root,"development",undefined,()=>{throw new Error("malformed");}),/malformed/);
  assert.equal(malformed.ack(),0);assert.equal(malformed.sealed(),null);
  await withFinalityProof(malformed.root,"development",undefined,()=>malformed.verify());await closeFinalityGuard(malformed.root);
  const uncertain=fixture();uncertain.fail();
  await assert.rejects(withFinalityProof(uncertain.root,"development",undefined,()=>uncertain.verify()),/uncertain/);
  assert.equal(uncertain.ack(),0);
  await assert.rejects(withFinalityProof(uncertain.root,"development",undefined,()=>{}),/Reopen/);await closeFinalityGuard(uncertain.root);
});


test("a valid already-prepared frame survives newer honest heads until its signed interval closes",async()=>{
  const f=fixture();const signedAnchor=1n;
  await withFinalityProof(f.root,"development",undefined,height=>{
    assert.ok(height>signedAnchor,"the prover may finish after other contexts advanced");
    if(height>=100n)throw new Error("expired");
  });
  await assert.rejects(withFinalityProof(f.root,"development",undefined,height=>{
    if(height>=9n)throw new Error("expired");
  }),/expired/);
  assert.equal(f.sealed(),null,"signed expiry refusal never fabricates an execution or a conflict");
  await closeFinalityGuard(f.root);
});
