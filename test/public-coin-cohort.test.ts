import assert from "node:assert/strict";
import test from "node:test";
import type { TenraiClient } from "../src/client.ts";
import { PublicCoinInventory } from "../src/wallet/public-coin-source.ts";
import { testPublicCoins } from "./support/public-inventory.ts";

const id=(n:number)=>n.toString(16).padStart(96,"0");
const point=(n:number)=>({transaction_id:id(n),output_index:0});
const output=(n:number,amount:bigint,height:number)=>({outpoint:point(n),amount:amount.toString(),created_finalized_height:height,source:"regular"});
const anchor=(height:number)=>({height,cut_id:id(height),state_root:id(height+100)});
const event=(n:number,amount:bigint,height:number,kind:"received"|"spent")=>({outpoint:point(n),amount:amount.toString(),finalized_height:height,source:"regular",kind,transaction_id:kind==="spent"?id(90):null});
const found=(held:{address:string;atoms:bigint;utxos:number}[])=>({used:{receive:1,change:-1},active:held.map(row=>row.address),indexedHeight:10,
  observed:[{address:"a",height:10},{address:"b",height:10}],held:held.map((row,index)=>({...row,index,branch:"receive" as const}))});
async function total(inventory:PublicCoinInventory){let value=0n,count=0,after:string|undefined;
  for(;;){const page=await inventory.page({limit:256,...(after===undefined?{}:{after})});
    for(const row of page.coins){value+=row.amount;count++;}if(page.nextAfter===null)return {value,count};after=page.nextAfter;}
}

function finite(client:TenraiClient):TenraiClient{
  if(typeof client.address.history==="function"){
    const read=client.address.history.bind(client.address);
    client.address.historyRange=async(address,after,target,options)=>{
      const page=await read(address,options);return {...page,events:page.events
        .filter(event=>after<event.finalized_height&&event.finalized_height<=target)
        .sort((a,b)=>a.finalized_height-b.finalized_height||Number(a.kind==="spent")-Number(b.kind==="spent")
          ||a.outpoint.transaction_id.localeCompare(b.outpoint.transaction_id)||a.outpoint.output_index-b.outpoint.output_index)};
    };
  }return client;
}

test("a previously empty address receives its funds at the common account target",async()=>{
  const store=await testPublicCoins();
  const client={address:{
    async utxoBatch(){return {indexed_height:11,addresses:[{address:"a",utxos:[],truncated:false}]};},
    async history(address:string){assert.equal(address,"b");return {address,indexed_height:12,history_from:0,events:[event(2,100n,11,"received")],next_cursor:null};},
  }} as unknown as TenraiClient;
  const inventory=await PublicCoinInventory.open(finite(client),found([{address:"a",atoms:100n,utxos:1}]),async()=>store,()=>false,100);
  try{assert.equal(inventory.finalizedHeight,11);assert.deepEqual(await total(inventory),{value:100n,count:1});
    assert.deepEqual((await inventory.largest(8)).map(row=>row.address),["b"]);
  }finally{await inventory.close();}
  assert.throws(()=>inventory.finalizedHeight,/incomplete|cancelled/);
});

test("honest mixed base heads do not count both the old input and its intra-wallet replacement",async()=>{
  const store=await testPublicCoins();
  const client={address:{
    async utxoBatch(){return {indexed_height:10,addresses:[{address:"a",utxos:[],truncated:true},{address:"b",utxos:[],truncated:true}]};},
    async utxos(address:string){return {address,anchor:anchor(address==="a"?10:11),
      utxos:address==="a"?[output(1,37n,9)]:[output(2,63n,9),output(3,37n,11)],next_cursor:null};},
    async history(address:string){
      if(address==="a"){
        return {address,indexed_height:12,history_from:0,
          events:[event(4,7n,12,"received"),event(1,37n,11,"spent")],next_cursor:null};
      }
      return {address,indexed_height:11,history_from:0,events:[],next_cursor:null};
    },
  }} as unknown as TenraiClient;
  const inventory=await PublicCoinInventory.open(finite(client),found([{address:"a",atoms:37n,utxos:1},{address:"b",atoms:63n,utxos:1}]),async()=>store,()=>false,100);
  try{assert.equal(inventory.finalizedHeight,11);assert.deepEqual(await total(inventory),{value:100n,count:2});
    assert.equal(await inventory.get(id(1)+":0"),null);assert.equal(await inventory.get(id(4)+":0"),null,"events newer than fixed target are excluded");
  }finally{await inventory.close();}
});

test("same-cut received then spent events never survive the fixed account cohort",async()=>{
  const store=await testPublicCoins();
  const client={address:{
    async utxoBatch(){return {indexed_height:11,addresses:[{address:"a",utxos:[output(1,100n,9)],truncated:false}]};},
    async history(address:string){return {address,indexed_height:12,history_from:0,events:[event(2,5n,11,"spent"),event(2,5n,11,"received")],next_cursor:null};},
  }} as unknown as TenraiClient;
  const inventory=await PublicCoinInventory.open(finite(client),found([{address:"a",atoms:100n,utxos:1}]),async()=>store,()=>false,100);
  try{assert.equal(inventory.finalizedHeight,11);assert.deepEqual(await total(inventory),{value:100n,count:1});
    assert.equal(await inventory.get(id(2)+":0"),null);
  }finally{await inventory.close();}
});

test("expired history or an index behind the common target cannot publish a ready cache",async()=>{
  for(const mode of ["gap","behind"]){
    const store=await testPublicCoins();let closed=0;const close=store.close.bind(store);store.close=async()=>{closed++;await close();};
    const client={address:{
      async utxoBatch(){return {indexed_height:11,addresses:[{address:"a",utxos:[output(1,100n,9)],truncated:false}]};},
      async history(address:string){return {address,indexed_height:mode==="behind"?10:11,history_from:mode==="gap"?12:0,events:[],next_cursor:null};},
    }} as unknown as TenraiClient;
    await assert.rejects(PublicCoinInventory.open(finite(client),found([{address:"a",atoms:100n,utxos:1}]),async()=>store,()=>false,100),/history|range/);
    assert.equal(closed,1);
  }
});

test("all account rows are checked before ready even when the caller supplies a bad aggregate",async()=>{
  const store=await testPublicCoins();
  const client={address:{async utxoBatch(){return {indexed_height:10,addresses:[
    {address:"a",utxos:[output(1,(1n<<128n)-1n,9)],truncated:false},{address:"b",utxos:[output(2,1n,9)],truncated:false}]};}}} as unknown as TenraiClient;
  await assert.rejects(PublicCoinInventory.open(finite(client),found([{address:"a",atoms:1n,utxos:1},{address:"b",atoms:1n,utxos:1}]),async()=>store,()=>false,100),/overflow/);
});
