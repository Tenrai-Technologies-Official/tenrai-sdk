import test from "node:test";
import assert from "node:assert/strict";
import {PrivateNotes} from "../src/wallet/private-notes.ts";
import {protocolBindings} from "../src/wallet/runtime.ts";
import {attachFinalityGuard,closeFinalityGuard} from "../src/wallet/finality-guard.ts";
import {indexedDbFinalityGuardStore} from "../src/wallet/finality-guard-indexeddb.ts";
import {finalityGuardBrowserModel} from "./support/finality-guard-browser.mjs";

test("first aborted private status/head polls retain one owned context until close without accepting any proof",async()=>{
  const wasm=await protocolBindings(),entropy=new Uint8Array(32).fill(79),root=new wasm.WalletRoot(entropy,"");
  entropy.fill(0);
  const model=finalityGuardBrowserModel(),guard=indexedDbFinalityGuardStore(model);
  attachFinalityGuard(root,guard);
  let created=0,freed=0,requests=0,financialWrites=0;
  class WaitingHead{
    constructor(){created++;}
    startHeadOnly(){}
    next(){return '{"kind":"anchor"}';}
    free(){freed++;}
    // Deliberately no takeAnchor/takeBridge/takeCutProof: this fixture cannot accept a quorum.
  }
  const main=new wasm.PrivateScan(root,"development",undefined,0,undefined,undefined);
  const signal=new AbortController().signal;
  const sends={useEvidence(){},list(){return [{kind:"private_register"}];},close:async()=>{},check:async()=>{throw new Error("an unverified poll cannot settle");}};
  const journal={signal,assertOpen(){},run:<T>(work:()=>Promise<T>)=>work(),drained:async()=>{}};
  const client={privateTransfers:{anchor:async()=>{requests++;throw new DOMException("fixture transport abort","AbortError");}}};
  const store={id:"cold-owner",read:async()=>null,write:async()=>{financialWrites++;throw new Error("read-only aborted poll");}};
  const Constructor=PrivateNotes as unknown as new(...args:unknown[])=>PrivateNotes;
  const notes=new Constructor(main,client,store,{wasm:{...wasm,PrivateScan:WaitingHead},root,network:"development",account:0,
    coins:async()=>[],sends,resolved(){},journal,ownsJournal:false,ownsLocalPages:false,ownsInventoryPages:false,genesis:undefined});
  try{
    for(let attempt=0;attempt<2;attempt++){
      await assert.rejects(notes.registrationStatus(),{name:"AbortError"});
      assert.equal(created,1);assert.equal(freed,0);
    }
    await assert.rejects(notes.checkRegistrations(),{name:"AbortError"});
    assert.equal(created,1);assert.equal(requests,3);assert.equal(financialWrites,0);
    assert.equal(root.finalityHalted("development",undefined),false);
    assert.equal(root.finalityHeight("development",undefined),0n);
  }finally{await notes.close();assert.equal(freed,1);await closeFinalityGuard(root);await guard.close();root.free();}
});
