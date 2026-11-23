import assert from "node:assert/strict";
import test from "node:test";
import type { TenraiClient } from "../src/client.ts";
import { PublicCoinInventory } from "../src/wallet/public-coin-source.ts";
import { publicCoinCursor } from "../src/wallet/public-coin-store.ts";
import { testPublicCoins } from "./support/public-inventory.ts";

const id="b".repeat(96),point={transaction_id:id,output_index:0};
test("an address history cannot remove a different cached address's output",async()=>{
  const store=await testPublicCoins();let removed=0,closed=0;
  const remove=store.removePage.bind(store),close=store.close.bind(store);
  store.removePage=async keys=>{removed+=keys.length;await remove(keys);};
  store.close=async()=>{closed+=1;};
  const record={outpoint:point,amount:"100",created_finalized_height:9,source:"regular"};
  const client={address:{
    async utxoBatch(){return {indexed_height:10,addresses:[
      {address:"b",utxos:[record],truncated:false},{address:"a",utxos:[],truncated:true}]};},
    async utxos(){return {address:"a",anchor:{height:10,cut_id:"1".repeat(96),state_root:"2".repeat(96)},utxos:[],next_cursor:null};},
    async historyRange(address:string){return {address,indexed_height:11,history_from:0,events:address==="a"?[
      {finalized_height:11,kind:"spent",outpoint:point,amount:"100",source:"regular",transaction_id:"c".repeat(96)}]:[],next_cursor:null};},
  }} as unknown as TenraiClient;
  const found={used:{receive:1,change:-1},active:["b","a"],indexedHeight:10,
    observed:[{address:"b",height:10},{address:"a",height:10},{address:"c",height:11}],
    held:[{address:"b",branch:"receive" as const,index:0,atoms:100n,utxos:1},{address:"a",branch:"receive" as const,index:1,atoms:1n,utxos:1}]};
  await assert.rejects(PublicCoinInventory.open(client,found,async()=>store,()=>false,100),/another cached address/);
  assert.equal(removed,0);assert.equal(closed,1);
  assert.equal((await store.get(publicCoinCursor({address:"b",transactionId:id,outputIndex:0,amount:100n,height:9})))?.address,"b");
  await close();
});
