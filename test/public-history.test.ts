import assert from "node:assert/strict";
import test from "node:test";
import type {AddressEvent} from "../src/types/address.ts";
import type {TenraiClient} from "../src/client.ts";
import {PublicHistory,collectPublicHistory} from "../src/wallet/public-history.ts";
const event=(index:number,height=index):AddressEvent=>({
  finalized_height:height,kind:"received",outpoint:{transaction_id:index.toString(16).padStart(96,"0"),output_index:0},
  amount:"1",source:"regular",transaction_id:null,
});
test("ten thousand public addresses retain only the globally requested transactions",async()=>{
  let active=0,peak=0;
  const client={address:{async history(address:string){
    active+=1;peak=Math.max(peak,active);await Promise.resolve();active-=1;
    const index=Number(address.slice(7));return {address,indexed_height:10000,history_from:0,events:[event(index)],next_cursor:null};
  }}} as unknown as TenraiClient;
  const rows=await collectPublicHistory(client,Array.from({length:10000},(_,i)=>"address"+i),3);
  assert.ok(peak<=4);assert.equal(rows.length,3);assert.deepEqual(rows.map(row=>row.finalized_height),[9999,9998,9997]);
});
test("duplicate history pages cannot change amounts, heights or address attribution",()=>{
  const history=new PublicHistory(2),row=event(1,5);
  history.take("address",row);history.take("address",row);assert.equal(history.bufferedRows,1);
  assert.throws(()=>history.take("address",{...row,amount:"2"}),/immutable/);
  assert.throws(()=>history.take("foreign",row),/immutable/);
  assert.throws(()=>history.take("address",{...row,finalized_height:6}),/height/);
});
test("one poisoned transaction cannot silently saturate its history total",()=>{
  const history=new PublicHistory(1),row={...event(1,5),amount:((1n<<128n)-1n).toString()};
  history.take("address",row);
  assert.throws(()=>history.take("address",{...row,outpoint:{...row.outpoint,output_index:1},amount:"1"}),/overflow/);
});
test("worker failure drains the other bounded outstanding reads",async()=>{
  let release!:()=>void,active=0;
  const pending=new Promise<void>(yes=>{release=yes;});
  const client={address:{async history(address:string){
    if(address==="bad")throw new Error("controlled page failure");
    active+=1;await pending;active-=1;return {address,indexed_height:1,history_from:0,events:[],next_cursor:null};
  }}} as unknown as TenraiClient;
  const query=collectPublicHistory(client,["bad","address1","address2","address3"],2);
  let ended=false;void query.then(()=>{ended=true;},()=>{ended=true;});
  await Promise.resolve();await Promise.resolve();assert.equal(ended,false);assert.equal(active,3);
  release();await assert.rejects(query,/controlled page failure/);assert.equal(active,0);
});
