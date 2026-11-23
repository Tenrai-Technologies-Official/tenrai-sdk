import assert from "node:assert/strict";
import test from "node:test";
import {TenraiClient} from "../src/client.ts";
import {KeyChain} from "../src/wallet/keychain.ts";
import type {Scan} from "../src/wallet/funds.ts";
import type {NodeInfo} from "../src/types/node.ts";
import {protocolBindings} from "../src/wallet/runtime.ts";
import {WalletAddresses} from "../src/wallet/wallet-addresses.ts";
import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import {apiError,json,routedFetch} from "./support/fetch.ts";

const id=(n:number)=>n.toString(16).padStart(96,"0");
const output=(n:number,height:number)=>({outpoint:{transaction_id:id(n),output_index:0},amount:"100",
  created_finalized_height:height,source:"regular" as const});
interface RangeRequest{at_height:number;addresses:{address:string;after_height:number}[]}
/** Advisory transport model; the actual WASM authenticates cache checkpoints, not these node facts. */
async function fixture(){
  let batches=0,factories=0,closes=0,gap=false;
  const wasm=await protocolBindings(),root=new wasm.WalletRoot(new Uint8Array(32).fill(31),"");
  const keys=new KeyChain(wasm,root,"development",0),a=keys.key("receive",0).address,b=keys.key("receive",1).address;
  const binding=new wasm.PublicCoinCache(root,"development",undefined,0),chainId=binding.chainId;binding.free();
  const info:NodeInfo={api_version:1,network:"development",chain_id:chainId,protocol_version:2,
    params_hash:id(50),node_version:"cache-component-fixture",identity:"11".repeat(32),storage_mode:"full",
    history_floor:0,address_index_height:11,
    finalized:{height:11,cut_id:id(11),state_root:id(11),validator_set_id:id(11)},started_at_millis:0};
  const cache=new WalletAddresses(keys,"development",0,()=>false,{publicCoinStore:async scope=>{
    factories++;const store=await testPersistentPublicCoins(scope),close=store.close.bind(store);
    store.close=async()=>{closes++;await close();};return store;
  }},wasm);
  const http=routedFetch({
    "GET /v1/node/info":()=>json(info),
    ["GET /v1/address/"+a+"/utxos"]:()=>{batches++;return json({api_version:1,network:"development",
      address:a,anchor:{height:10,cut_id:id(10),state_root:id(10)},utxos:[output(1,9)],next_cursor:null});},
    "POST /v1/address/history-range":({body})=>{
      const request=body as RangeRequest;
      assert.ok(Array.isArray(request.addresses));
      const events=request.addresses.flatMap(row=>row.address===a&&row.after_height<11&&request.at_height>=11
        ?[{...output(2,11),address:a,finalized_height:11,kind:"received",transaction_id:id(2)},
          {...output(1,9),address:a,finalized_height:11,kind:"spent",transaction_id:id(3)}]:[]);
      return json({api_version:1,at_height:request.at_height,indexed_height:request.at_height,
        history_from:gap?request.at_height+1:0,events,completed:request.addresses.map(row=>row.address),next_cursor:null});
    },
    "POST /v1/address/balances":()=>apiError(503,"unavailable","fresh balances are unavailable"),
  });
  const client=new TenraiClient({url:"http://cache-component.invalid",fetch:http.fetch,retries:0});
  const observed=(height:number):Scan=>({used:{receive:0,change:-1},active:[a],indexedHeight:height,
    observed:[{address:a,height},{address:b,height}],held:[{address:a,atoms:100n,utxos:1,index:0,branch:"receive"}]});
  return {cache,client,info,observed,counts:()=>({batches,factories,closes}),gap:()=>{gap=true;},
    async close(){try{await cache.close();}finally{keys.close();}}};
}
test("a second payment reconciles one retained generation instead of downloading every UTXO",async()=>{
  const f=await fixture(),first=await f.cache.openCoins(f.client,f.observed(10));
  try{
    assert.equal((await first.largest(8))[0]?.transactionId,id(1));await first.close();
    assert.deepEqual(f.counts(),{batches:1,factories:1,closes:0});
    const next=await f.cache.openCoins(f.client,f.observed(11));
    assert.equal(next.finalizedHeight,11);assert.equal(await next.get(id(1)+":0"),null);
    assert.equal((await next.largest(8))[0]?.transactionId,id(2));await next.close();
    assert.deepEqual(f.counts(),{batches:1,factories:1,closes:0});
  }finally{await f.close();}
  assert.deepEqual(f.counts(),{batches:1,factories:1,closes:1});
});
test("only one selection lease can observe or mutate retained public holdings",async()=>{
  const f=await fixture(),first=await f.cache.openCoins(f.client,f.observed(10));
  try{
    let entered=false;const pending=f.cache.openCoins(f.client,f.observed(11)).then(value=>{entered=true;return value;});
    await Promise.resolve();await Promise.resolve();assert.equal(entered,false);
    await first.close();const next=await pending;
    await assert.rejects(first.page(),/lease closed/);assert.equal(next.finalizedHeight,11);await next.close();
  }finally{await f.close();}
});
test("an expired finite range with unavailable fresh balances never publishes partial holdings",async()=>{
  const f=await fixture(),first=await f.cache.openCoins(f.client,f.observed(10));await first.close();f.gap();
  try{
    await assert.rejects(f.cache.openCoins(f.client,f.observed(11)),/unavailable|history|range/);
    assert.deepEqual(f.counts(),{batches:1,factories:1,closes:1});
  }finally{await f.close();}
});
test("wallet close cancels the active lease and drains an already-started head request",async()=>{
  const f=await fixture();let answer!:(value:NodeInfo)=>void,noticed!:()=>void;
  const started=new Promise<void>(resolve=>{noticed=resolve;});
  f.client.node.info=()=>new Promise<NodeInfo>(resolve=>{answer=resolve;noticed();});
  const opening=f.cache.openCoins(f.client,f.observed(10));void opening.catch(()=>{});
  await started;
  let closed=false;const closing=f.cache.close().then(()=>{closed=true;});
  await Promise.resolve();assert.equal(closed,false);
  answer(f.info);await assert.rejects(opening,/closed/);await closing;
  assert.equal(closed,true);assert.equal(f.counts().factories,0);await f.close();
});
