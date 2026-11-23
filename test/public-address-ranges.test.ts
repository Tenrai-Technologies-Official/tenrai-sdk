import assert from "node:assert/strict";
import test from "node:test";
import {AddressApi,utxoPageQuery} from "../src/api/address.ts";
import type {Transport} from "../src/http.ts";
test("moving point pagination is explicit and cannot be confused with a pinned token",()=>{
  const after="ab".repeat(52);
  assert.deepEqual(utxoPageQuery({after,limit:256}),{after,cursor:undefined,limit:256});
  for(const value of [after.toUpperCase(),"ab",after+"0","x".repeat(104)]){
    if(value===after)continue;assert.throws(()=>utxoPageQuery({after:value}),/canonical/);
  }
  assert.throws(()=>utxoPageQuery({after,cursor:"pinned"}),/mutually exclusive/);
});
test("finite forward history sends one immutable (start,end] range across every cursor page",async()=>{
  const calls:{path:string;query:unknown}[]=[];
  const http={get(path:string,query:unknown){calls.push({path,query});return Promise.resolve({});}} as unknown as Transport;
  const api=new AddressApi(http),owner="trai00000000",cursor="f1"+"00".repeat(118);
  await api.historyRange(owner,42,100,{limit:256});
  await api.historyRange(owner,42,100,{limit:256,cursor});
  assert.deepEqual(calls.map(row=>row.query),[
    {cursor:undefined,limit:256,after_height:42,at_height:100},
    {cursor,limit:256,after_height:42,at_height:100},
  ]);
  assert.ok(calls.every(row=>row.path==="/v1/address/"+owner+"/history"));
  for(const [after,target]of [[-1,1],[4,3],[0,Number.MAX_SAFE_INTEGER+1]]){
    assert.throws(()=>api.historyRange(owner,after!,target!),RangeError);
  }
  assert.equal(calls.length,2);
});
