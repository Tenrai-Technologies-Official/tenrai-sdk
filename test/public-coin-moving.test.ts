import assert from "node:assert/strict";
import test from "node:test";
import type {TenraiClient} from "../src/client.ts";
import {PublicCoinInventory} from "../src/wallet/public-coin-source.ts";
import {testPublicCoins} from "./support/public-inventory.ts";
const hash=(n:number)=>n.toString(16).padStart(96,"0");
const output=(n:number,height:number)=>({outpoint:{transaction_id:hash(n),output_index:0},amount:"1",created_finalized_height:height,source:"regular" as const});
type Row=ReturnType<typeof output>;
type Event={kind:"received"|"spent";finalized_height:number;outpoint:Row["outpoint"];amount:string;source:"regular";transaction_id:null};
function moving(){
  const initial=new Map<string,Row>(),state=new Map<string,Row>(),events:Event[]=[];
  for(let n=1000;n<4000;n++){const row=output(n,9);initial.set(hash(n),row);state.set(hash(n),row);}
  let height=10,millis=0,calls=0,utxoCalls=0,rangeCalls=0,reward=1_000_000,interrupt=false,poison="";
  const emit=(n:number,kind:"received"|"spent",at:number)=>{
    const row=output(n,at);events.push({kind,finalized_height:at,outpoint:row.outpoint,amount:"1",source:"regular",transaction_id:null});
    if(kind==="received")state.set(hash(n),row);else state.delete(hash(n));
  };
  const tick=()=>{
    if(++calls>2000)throw new Error("the scan chased a moving head instead of finishing");
    millis+=3000;const target=10+Math.floor(millis/2500);
    while(height<target){height++;for(let n=0;n<125;n++)emit(reward++,"received",height);
      if(height===11)emit(1,"received",height);
      if(height===12)emit(1100,"spent",height);
      if(height===13){emit(2,"received",height);emit(2,"spent",height);}
    }
  };
  const address={
    async utxoBatch(){return {indexed_height:10,addresses:[{address:"a",utxos:[],truncated:true}]};},
    async utxos(owner:string,options:{after?:string;cursor?:string;limit?:number}={}){
      tick();utxoCalls++;assert.equal(owner,"a");assert.equal(options.cursor,undefined,"a pinned token must never be used as a moving point");
      if(interrupt&&utxoCalls===3)throw new Error("network interrupted");
      const rows=[...state.values()].sort((a,b)=>a.outpoint.transaction_id.localeCompare(b.outpoint.transaction_id))
        .filter(row=>options.after===undefined||row.outpoint.transaction_id+"00000000">options.after);
      const limit=options.limit??256;
      return {address:owner,anchor:{height,cut_id:hash(height),state_root:hash(height+100)},utxos:rows.slice(0,limit),
        next_cursor:rows.length>limit?"pinned-"+height:null};
    },
    async historyRange(owner:string,after:number,target:number,options:{cursor?:string;limit?:number}={}){
      tick();rangeCalls++;assert.ok(height>=target);assert.ok(after<=target);
      const rows=(owner==="a"?events:[]).filter(event=>after<event.finalized_height&&event.finalized_height<=target)
        .sort((a,b)=>a.finalized_height-b.finalized_height||Number(a.kind==="spent")-Number(b.kind==="spent")
          ||a.outpoint.transaction_id.localeCompare(b.outpoint.transaction_id));
      const start=Number(options.cursor??0),limit=options.limit??256,result=rows.slice(start,start+limit);
      if(poison==="order"&&result.length>1)result.reverse();
      if(poison==="range"&&result.length)result[0]={...result[0]!,finalized_height:target+1};
      return {address:owner,indexed_height:height,history_from:poison==="gap"?after+2:0,
        events:result,next_cursor:start+limit<rows.length?String(start+limit):null};
    },
  };
  const expected=(target:number)=>{
    const rows=new Map(initial);
    for(const event of events){if(event.finalized_height>target)continue;
      if(event.kind==="received")rows.set(event.outpoint.transaction_id,output(Number.parseInt(event.outpoint.transaction_id,16),event.finalized_height));
      else rows.delete(event.outpoint.transaction_id);
    }return [...rows.keys()].sort();
  };
  return {address,expected,counters:()=>({calls,utxoCalls,rangeCalls,height}),stop:()=>{interrupt=true;},poison:(value:string)=>{poison=value;}};
}

const found={used:{receive:1,change:-1},active:["a"],indexedHeight:10,
  observed:[{address:"a",height:10},{address:"b",height:10}],
  held:[{address:"a",atoms:3000n,utxos:3000,index:0,branch:"receive" as const}]};
async function keys(inventory:PublicCoinInventory){
  const result:string[]=[];let after:string|undefined;
  for(;;){const page=await inventory.page({limit:256,...(after===undefined?{}:{after})});
    result.push(...page.coins.map(row=>row.transactionId));if(page.nextAfter===null)return result;after=page.nextAfter;}
}
test("three-second moving pages catch fifty rewards per second and publish a single exact cohort",async()=>{
  const service=moving(),store=await testPublicCoins();let clears=0;
  const clear=store.clearAddress.bind(store);store.clearAddress=async owner=>{clears++;return clear(owner);};
  const inventory=await PublicCoinInventory.open({address:service.address} as unknown as TenraiClient,found,async()=>store,()=>false,200_000);
  try{
    assert.deepEqual(await keys(inventory),service.expected(inventory.finalizedHeight));
    assert.ok(service.counters().height>inventory.finalizedHeight,"the current network keeps moving after the finite target");
    assert.ok(service.counters().utxoCalls>10);assert.ok(service.counters().rangeCalls>1);assert.equal(clears,1);
    assert.equal(await inventory.get(hash(1100)+":0"),null);assert.equal(await inventory.get(hash(2)+":0"),null);
    assert.notEqual(await inventory.get(hash(1)+":0"),null,"a key inserted behind the base cursor is recovered");
    assert.ok(256/3>50&&256/6<50,"one forward pass has sufficient service rate where two passes do not");
  }finally{await inventory.close();}
});
test("interruption never publishes a partial generation and a fresh generation can recover",async()=>{
  const broken=moving();broken.stop();const store=await testPublicCoins();let closed=false;
  const close=store.close.bind(store);store.close=async()=>{closed=true;await close();};
  await assert.rejects(PublicCoinInventory.open({address:broken.address} as unknown as TenraiClient,found,async()=>store,()=>false,200_000),/interrupted/);
  assert.equal(closed,true);
  const fresh=moving(),inventory=await PublicCoinInventory.open({address:fresh.address} as unknown as TenraiClient,found,testPublicCoins,()=>false,200_000);
  try{assert.deepEqual(await keys(inventory),fresh.expected(inventory.finalizedHeight));}finally{await inventory.close();}
});
test("out-of-order, out-of-range and unavailable finite history cannot become spendable",async()=>{
  for(const poison of ["order","range","gap"]){const service=moving();service.poison(poison);
    await assert.rejects(PublicCoinInventory.open({address:service.address} as unknown as TenraiClient,found,testPublicCoins,()=>false,200_000),/history|range|order/);}
});
