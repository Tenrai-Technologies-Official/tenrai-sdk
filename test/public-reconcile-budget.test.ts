import assert from "node:assert/strict";
import {test} from "node:test";
import {testFinality} from "./support/finality.ts";
import {PublicSendEvidence} from "../src/wallet/public-send-evidence.ts";
import type {PublicWalletState} from "../src/wallet/wallet-public.ts";
import type {Bindings} from "../src/wallet/runtime.ts";
import type {TenraiClient} from "../src/client.ts";
import type {OpenTransfer} from "../src/wallet/wallet.ts";

const id=(byte:number)=>byte.toString(16).padStart(96,"0");
const chain=id(7);
const transfer=(index:number)=>id(0x80+index);
const input=(index:number)=>id(0x90+index);
const turn=()=>new Promise<void>((resolve)=>setImmediate(resolve));
type Proof="present"|"refused"|"slow";

/** Expired transfers whose input proofs answer, fail or never answer, one behaviour per transfer. */
function fixture(proofs:Proof[]){
  const manifest=JSON.stringify({network:"development",chain_id:chain,transaction_limits:{max_wire_bytes:47104}});
  const entries=proofs.map((_,index):OpenTransfer=>({transactionId:transfer(index),wireHex:`f0${index.toString(16).padStart(2,"0")}`,manifest,
    validUntil:100n,sentAt:0,spends:[{key:`${input(index)}:0`,address:"dtrai1test"}]}));
  const open=new Map(entries.map((entry)=>[entry.transactionId,entry]));
  const claims=new Map(entries.map((entry)=>[entry.spends[0]!.key,entry.transactionId]));
  const asked:string[]=[];
  class Scan{
    startHeadOnly(){}next(){return '{"kind":"done"}';}
    registrationVerifiedHead(){return JSON.stringify({network:"development",chain_id:chain,finalized:{height:101,cut_id:id(1),state_root:id(2),validator_set_id:id(3)}});}
    free(){}
  }
  const wasm={PrivateScan:Scan,validateManifest:(text:string)=>text,
    inspectTransaction:(bytes:Uint8Array)=>{const index=bytes[1]!;return JSON.stringify({transaction_id:transfer(index),
      body:{transaction_id:transfer(index),chain_id:chain,valid_until_height:"100",inputs:[{transaction_id:input(index),output_index:0}]}});},
    verifyFinalizedUtxoPresence:()=>{}} as unknown as Bindings;
  const journal={chainId:chain,async retainUnknown(){throw new Error("every input here is still unspent");}};
  const state={wasm,network:"development",open,assertOpen(){},session:()=>undefined,journal:()=>journal,coinHeight:()=>undefined,async save(){},
    releaseOwned(owner:string,keys:readonly string[]){for(const key of keys)if(claims.get(key)===owner)claims.delete(key);},failRestore(){}} as unknown as PublicWalletState;
  const client={proofs:{async utxoPresence(_anchor:unknown,outpoints:{transaction_id:string}[],options:{signal:AbortSignal}){
    const index=proofs.findIndex((_,each)=>input(each)===outpoints[0]!.transaction_id);
    asked.push(transfer(index));
    if(proofs[index]==="refused")throw new Error("the input proof was refused");
    if(proofs[index]==="slow")await new Promise((_,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true}));
    return {network:"development",chain_id:chain,proofs:[{record:"00".repeat(118)}]};
  }}} as unknown as TenraiClient;
  const root=testFinality({}) as InstanceType<Bindings["WalletRoot"]>;
  const evidence=new PublicSendEvidence(state,{wasm,network:"development",account:0,root:()=>root,genesis:()=>undefined});
  return {open,claims,asked,evidence,client};
}

test("a refused input proof leaves the other expired transfers to close in the same pass",async()=>{
  const c=fixture(["refused","present"]);
  assert.deepEqual(await c.evidence.reconcile(c.client),[transfer(1)]);
  assert.deepEqual([...c.open.keys()],[transfer(0)]);
  assert.deepEqual([...c.claims.values()],[transfer(0)]);
});

test("each expired transfer has its own proof budget, so a slow proof does not starve the next",async(t)=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const c=fixture(["slow","present"]);
  const pass=c.evidence.reconcile(c.client);
  while(!c.asked.includes(transfer(0)))await turn();
  t.mock.timers.tick(11_999);
  await turn();
  assert.deepEqual(c.asked,[transfer(0)]);
  t.mock.timers.tick(1);
  assert.deepEqual(await pass,[transfer(1)]);
  assert.deepEqual([...c.open.keys()],[transfer(0)]);
  assert.deepEqual([...c.claims.values()],[transfer(0)]);
});

test("a pass in which every expired transfer fails reports the first failure and keeps all of them",async()=>{
  const c=fixture(["refused","refused"]);
  await assert.rejects(c.evidence.reconcile(c.client),/the input proof was refused/);
  assert.deepEqual(c.asked,[transfer(0),transfer(1)]);
  assert.equal(c.open.size,2);
  assert.equal(c.claims.size,2);
});

test("closing during a pass ends it before the remaining expired transfers",async()=>{
  const c=fixture(["slow","present"]);
  const pass=c.evidence.reconcile(c.client);
  while(!c.asked.includes(transfer(0)))await turn();
  const closing=c.evidence.close();
  await assert.rejects(pass);
  await closing;
  assert.deepEqual(c.asked,[transfer(0)]);
  assert.equal(c.open.size,2);
  assert.equal(c.claims.size,2);
});
