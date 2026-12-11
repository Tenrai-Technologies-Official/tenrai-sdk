import {testFinality} from "./support/finality.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { TenraiTimeoutError } from "../src/errors.ts";
import {PublicSendEvidence} from "../src/wallet/public-send-evidence.ts";
import type {PublicWalletState} from "../src/wallet/wallet-public.ts";
import type {Bindings} from "../src/wallet/runtime.ts";
import type {TenraiClient} from "../src/client.ts";
const id=(n:number)=>n.toString(16).padStart(96,"0");
function fixture(){
  const pending=new Map([["held",1n]]);let calls=0,checks=0,heads=0;
  let interrupt = false;
  let release:(()=>void)|undefined,hold=false;
  class Scan{startHeadOnly(){heads++;}next(){return '{"kind":"done"}';}free(){}
    registrationVerifiedHead(){return JSON.stringify({chain_id:id(1),network:"development",
      finalized:{height:9,cut_id:id(2),state_root:id(3),validator_set_id:id(4)}});}}
  const state={assertOpen(){},session(){return undefined;},pending,open:new Map()} as unknown as PublicWalletState;
  const root=testFinality({}) as InstanceType<Bindings["WalletRoot"]>;
  const context={wasm:{PrivateScan:Scan,verifyFinalizedUtxoSelection(request:string,response:string,expected:string){
      checks++;const asked=JSON.parse(request),got=JSON.parse(response),selected=JSON.parse(expected);
      assert.equal(asked.anchor.height,9);assert.equal(selected.coins.length,1);
      if(got.bad||selected.coins[0].amount!=="100"||selected.coins[0].address!=="owner"||selected.coins[0].created_finalized_height!==1)
        throw new Error("canonical selected proof mismatch");
    }} as unknown as Bindings,network:"development" as const,account:0,
    root:()=>root,genesis:()=>undefined};
  let bad=false;
  const client={proofs:{async utxoPresence(){calls++;if (interrupt) { interrupt = false; throw new TenraiTimeoutError("interrupted proof"); } if(hold)await new Promise<void>(resolve=>{release=resolve;});return {bad};}}} as unknown as TenraiClient;
  const verifier=new PublicSendEvidence(state,context),coin={address:"owner",transactionId:id(7),outputIndex:0,amount:100n,height:1};
  return {verifier,client,coin,pending,counts:()=>({calls,checks}),bad:()=>{bad=true;},hold:()=>{hold=true;},
    release:()=>{hold=false;release?.();}, interrupt: () => { interrupt = true; }, headReads: () => heads};
}
test("selected cache facts reach the canonical verifier at a fresh independently verified head",async()=>{
  const f=fixture();await f.verifier.verifyCoins(f.client,[f.coin],id(1));assert.deepEqual(f.counts(),{calls:1,checks:1});
  for(const coin of [{...f.coin,amount:99n},{...f.coin,address:"foreign"},{...f.coin,height:2}])
    await assert.rejects(f.verifier.verifyCoins(f.client,[coin],id(1)),/mismatch/);
  assert.deepEqual([...f.pending],[["held",1n]]);await f.verifier.close();
});
test("missing or corrupt selected proof never releases another original's reservation",async()=>{
  const f=fixture();f.bad();await assert.rejects(f.verifier.verifyCoins(f.client,[f.coin],id(1)),/mismatch/);
  await assert.rejects(f.verifier.verifyCoins(f.client,[f.coin,f.coin],id(1)),/repeat/);
  await assert.rejects(f.verifier.verifyCoins(f.client,[{...f.coin,height:undefined}],id(1)),/creation height/);
  assert.deepEqual([...f.pending],[["held",1n]]);await f.verifier.close();
});
test("the shared head-only verifier serializes concurrent selected proof work",async()=>{
  const f=fixture();f.hold();const first=f.verifier.verifyCoins(f.client,[f.coin],id(1));
  while(f.counts().calls===0)await Promise.resolve();
  const second=f.verifier.verifyCoins(f.client,[f.coin],id(1));await Promise.resolve();assert.equal(f.counts().calls,1);
  f.release();await first;await second;assert.equal(f.counts().calls,2);await f.verifier.close();
});

test("an interrupted proof refreshes the head once before authorizing any selection", async () => {
  const f = fixture();
  f.interrupt();
  assert.equal(await f.verifier.verifyCoins(f.client, [f.coin], id(1), { from: 8n, until: 10n }), 9n);
  assert.equal(f.headReads(), 2);
  assert.deepEqual(f.counts(), { calls: 2, checks: 1 });
  await assert.rejects(f.verifier.verifyCoins(f.client, [f.coin], id(1), { from: 10n, until: 20n }), /validity window/);
  assert.deepEqual(f.counts(), { calls: 2, checks: 1 });
  await f.verifier.close();
});
