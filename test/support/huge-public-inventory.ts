import assert from "node:assert/strict";
import {TenraiClient} from "../../src/client.ts";
import type {NodeInfo} from "../../src/types/node.ts";
import type {PublicCoin} from "../../src/wallet/public-coin-store.ts";
import {Wallet} from "../../src/wallet/wallet.ts";
import {protocolBindings} from "../../src/wallet/runtime.ts";
import {testPersistentPublicCoins} from "./persistent-public-inventory.ts";
import {MNEMONIC} from "./wallet.ts";
import {json,routedFetch,type Handler} from "./fetch.ts";

const HEIGHT=100,CREATED=10,BASE=100_000_000n,PAGE=256;
export const inventoryId=(index:number)=>(index+1).toString(16).padStart(96,"0");
const key=(index:number)=>inventoryId(index)+"00000000";
/** Every1000 rows has balanced deltas, so both full fixtures retain exactly count*BASE atoms. */
export function inventoryAmount(index:number):bigint{
  const offset=index%1000;
  return BASE+(offset===0?2n:offset===1?-2n:offset===2?1n:offset===3?-1n:0n);
}
export function largestInventoryRows(count:number,limit=PAGE){
  const rows:{transactionId:string;amount:bigint}[]=[];
  const add=(index:number)=>rows.push({transactionId:inventoryId(index),amount:inventoryAmount(index)});
  for(const offset of [0,2])for(let index=offset;index<count&&rows.length<limit;index+=1000)add(index);
  for(let index=4;index<count&&rows.length<limit;index++)if(index%1000>=4)add(index);
  return rows;
}
/** Read/cache model only. Invented advisory rows NEVER receive a QC or signing authorization. */
export async function hugePublicInventory(count:9000|250000){
  const wasm=await protocolBindings(),entropy=wasm.mnemonicEntropy(MNEMONIC);
  const root=new wasm.WalletRoot(entropy,"");entropy.fill(0);
  let chain:string;
  try{const scope=new wasm.PublicCoinCache(root,"development",undefined,0);
    try{chain=scope.chainId;}finally{scope.free();}}
  finally{root.free();}
  const state={basePages:0,baseRows:0,maxBaseRows:0,historyPages:0,maxOwners:0,maxRequested:0,
    cacheFactories:0,cacheCloses:0,signingRequests:0};
  const wallet=await Wallet.fromMnemonic(MNEMONIC,{network:"development",publicCoinStore:async namespace=>{
    state.cacheFactories++;const store=await testPersistentPublicCoins(namespace),close=store.close.bind(store);
    let closing:Promise<void>|undefined;
    store.close=()=>closing??=(async()=>{await close();state.cacheCloses++;})();return store;
  }});
  const owner=wallet.address(),cut=(n:number)=>n.toString(16).padStart(96,"0"),height=HEIGHT;
  // The chain identity/CC scope comes from actual locally compiled Development Genesis.
  // Other node/status metadata remains explicitly advisory; this fixture offers no manifest/QC.
  const info:NodeInfo={api_version:1,network:"development",chain_id:chain,protocol_version:2,
    params_hash:cut(0),node_version:"read-only-inventory-model",identity:"00".repeat(32),storage_mode:"full",
    history_floor:0,address_index_height:height,
    finalized:{height,cut_id:cut(height),state_root:cut(height+1),validator_set_id:cut(height+2)},started_at_millis:0};
  const record=(index:number)=>({outpoint:{transaction_id:inventoryId(index),output_index:0},
    amount:inventoryAmount(index).toString(),created_finalized_height:CREATED,source:"regular"as const});
  function requested(body:unknown):string[]{
    assert.ok(body&&typeof body==="object"&&"addresses"in body);
    const names=body.addresses;
    assert.ok(Array.isArray(names)&&names.length>0&&names.length<=64&&names.every(value=>typeof value==="string"));
    assert.equal(new Set(names).size,names.length);return names as string[];
  }
  let nextBaseIndex=0;
  const routes:Record<string,Handler>={
    "GET /v1/node/info":()=>json(info),
    "POST /v1/address/balances":({body})=>json({api_version:1,indexed_height:height,
      balances:requested(body).map(address=>({address,balance:address===owner?(BigInt(count)*BASE).toString():"0",utxos:address===owner?count:0}))}),
    "POST /v1/address/changes":({body})=>{
      requested(body);return json({api_version:1,after_height:(body as{after_height:number}).after_height,
        indexed_height:height,changes:[],resync:[]});
    },
    ["GET /v1/address/"+owner+"/utxos"]:({url})=>{
      assert.equal(url.searchParams.has("cursor"),false,"managed base walks use moving after points");
      const limit=Number(url.searchParams.get("limit"));assert.ok(Number.isSafeInteger(limit)&&limit>=1&&limit<=PAGE);
      const after=url.searchParams.get("after");
      let first=0;
      if(after!==null){assert.match(after,/^[0-9a-f]{104}$/);assert.equal(after.slice(96),"00000000");
        first=Number(BigInt("0x"+after.slice(0,96)));assert.ok(Number.isSafeInteger(first)&&first>=1&&first<count);}
      assert.equal(first,nextBaseIndex,"the retained scan must not restart or skip its base prefix");
      const end=Math.min(count,first+limit),utxos=Array.from({length:end-first},(_,offset)=>record(first+offset));
      nextBaseIndex=end;state.basePages++;state.baseRows+=utxos.length;
      state.maxBaseRows=Math.max(state.maxBaseRows,utxos.length);state.maxRequested=Math.max(state.maxRequested,limit);
      return json({api_version:1,network:"development",address:owner,anchor:info.finalized,utxos,
        // A non-null pinned token is a has-more hint only; it must never become the after-point.
        next_cursor:end<count?"ff".repeat(16):null});
    },
    "POST /v1/address/history-range":({body})=>{
      const request=body as{at_height:number;addresses:{address:string;after_height:number}[];limit:number;cursor?:string};
      assert.equal(request.at_height,height);assert.equal(request.cursor,undefined);
      assert.ok(request.addresses.length>=1&&request.addresses.length<=64&&request.addresses.every(row=>row.after_height===height));
      assert.ok(request.limit>=1&&request.limit<=PAGE);state.historyPages++;
      state.maxOwners=Math.max(state.maxOwners,request.addresses.length);
      return json({api_version:1,at_height:height,indexed_height:height,history_from:0,
        events:[],completed:request.addresses.map(row=>row.address),next_cursor:null});
    },
  };
  const reject:Handler=()=>{state.signingRequests++;throw new Error("Read-only fixture has no cryptographic spend authority");};
  for(const name of ["GET /v1/transactions/manifest","GET /v1/private/anchor","POST /v1/proofs/utxo-presence","POST /v1/transactions"])
    routes[name]=reject;
  const transport=routedFetch(routes);
  return {wallet,client:new TenraiClient({url:"http://huge-inventory.invalid",target:"node",fetch:transport.fetch,retries:0}),
    state,owner,height,count,close:()=>wallet.close()};
}
/** Walk the public outputPage API with one bounded page and no global output array/set. */
export async function allInventoryOutputs(fixture:Awaited<ReturnType<typeof hugePublicInventory>>){
  let next:string|undefined,previous:string|undefined,outputs=0,atoms=0n,pages=0,maximumPageSize=0;
  for(;;){
    const page=await fixture.wallet.outputPage(fixture.client,{limit:PAGE,...(next===undefined?{}:{after:next})});
    assert.equal(page.indexedHeight,fixture.height);assert.ok(page.coins.length>=1&&page.coins.length<=PAGE);
    maximumPageSize=Math.max(maximumPageSize,page.coins.length);pages++;
    assert.ok(pages<=Math.ceil(fixture.count/PAGE),"the complete output walk must end within its bounded inventory pages");
    for(const coin of page.coins){
      const actualKey=coin.transactionId+coin.outputIndex.toString(16).padStart(8,"0");
      assert.equal(coin.address,fixture.owner);assert.equal(coin.outputIndex,0);assert.equal(coin.height,CREATED);
      assert.equal(actualKey,key(outputs));assert.equal(coin.amount,inventoryAmount(outputs));
      if(previous!==undefined)assert.ok(actualKey>previous);
      previous=actualKey;outputs++;assert.ok(outputs<=fixture.count);atoms+=coin.amount;
    }
    if(page.nextAfter===null)break;
    assert.match(page.nextAfter,/^[0-9a-f]{104}$/);assert.equal(page.nextAfter,previous);
    if(next!==undefined)assert.ok(page.nextAfter>next);next=page.nextAfter;
  }
  return {outputs,atoms,pages,maximumPageSize};
}
export function assertLargestInventory(rows:readonly Pick<PublicCoin,"transactionId"|"amount">[],count:number){
  assert.equal(rows.length,PAGE);assert.deepEqual(rows.map(({transactionId,amount})=>({transactionId,amount})),largestInventoryRows(count));
  for(let index=1;index<rows.length;index++){
    const previous=rows[index-1]!,next=rows[index]!;
    assert.ok(previous.amount>next.amount||previous.amount===next.amount&&previous.transactionId<next.transactionId);
  }
}
