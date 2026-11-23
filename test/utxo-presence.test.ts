import assert from "node:assert/strict";
import {test} from "node:test";
import {TenraiClient} from "../src/index.ts";
import {json,routedFetch} from "./support/fetch.ts";
const hash="01".repeat(48);
const anchor={height:10,cut_id:hash,state_root:hash,validator_set_id:hash};
const point={transaction_id:"02".repeat(48),output_index:0};
type MutableAnswer = Omit<ReturnType<typeof answer>, "proofs"> & {
  proofs: {outpoint: typeof point; record?: string | null; proof: string}[];
};
function firstProof(row:MutableAnswer){
  const proof=row.proofs[0];
  assert.ok(proof,"the mutation fixture needs one original proof row");
  return proof;
}
const answer=()=>({api_version:1,network:"development",chain_id:hash,anchor,
  state_commitment:"00".repeat(842),proofs:[{outpoint:point,record:null,proof:"00000000"}]});
test("presence transports explicit absence with exact bounded requested coverage",async()=>{
  let sent:unknown;
  const {fetch}=routedFetch({"POST /v1/proofs/utxo-presence":async(request)=>{sent=request.body;return json(answer());}});
  const client=new TenraiClient({fetch});
  const result=await client.proofs.utxoPresence(anchor,[point]);
  assert.equal(result.proofs[0]?.record,null);assert.deepEqual(sent,{api_version:1,anchor,outpoints:[point]});
  assert.throws(()=>client.proofs.utxoPresence(anchor,[]));
  assert.throws(()=>client.proofs.utxoPresence(anchor,[point,point]));
  assert.throws(()=>client.proofs.utxoPresence(anchor,Array.from({length:9},(_,i)=>({...point,output_index:i}))));
});
test("presence rejects omitted records, swapped keys, truncation and unrelated anchors",async()=>{
  for(const change of [
    (row:MutableAnswer)=>{delete firstProof(row).record;},
    (row:MutableAnswer)=>{row.proofs=[];},
    (row:MutableAnswer)=>{firstProof(row).outpoint={...point,output_index:1};},
    (row:MutableAnswer)=>{row.anchor={...anchor,height:11};},
    (row:MutableAnswer)=>{firstProof(row).proof="00";},
    (row:MutableAnswer)=>{firstProof(row).proof="00".repeat(50627);},
  ]){
    const row:MutableAnswer=answer();change(row);
    const {fetch}=routedFetch({"POST /v1/proofs/utxo-presence":()=>json(row)});
    await assert.rejects(new TenraiClient({fetch}).proofs.utxoPresence(anchor,[point]));
  }
});
