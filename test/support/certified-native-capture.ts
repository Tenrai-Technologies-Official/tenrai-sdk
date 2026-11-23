import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {isAbsolute} from "node:path";
import {TenraiClient} from "../../src/client.ts";
import type {NodeInfo} from "../../src/types/node.ts";
import type {FinalizedCut,UtxoSource} from "../../src/types/common.ts";
import type {PrivateAnchor,FinalityBridge,FinalizedCutProofAnswer} from "../../src/types/private.ts";
import type {FinalizedUtxoPresenceResponse} from "../../src/types/mempool.ts";
import type {TransactionManifest} from "../../src/types/transaction.ts";
import type {NativeLockDescriptor,NativeLockRequest,NativeLockSession} from "../../src/wallet/native-locks.ts";
import {Wallet} from "../../src/wallet/wallet.ts";
import {protocolBindings} from "../../src/wallet/runtime.ts";
import {testFinalityGuard,testPersistentPublicCoins} from "./persistent-public-inventory.ts";
import {durableCapturedOptions} from "./durable-captured-wallet.ts";
import {apiError,json,routedFetch,type Handler} from "./fetch.ts";

type Request=Parameters<NativeLockSession["prepareSpend"]>[1];
interface CapturedRequest extends Omit<Request,"maxFee">{maxFee?:string}
export interface CapturedUtxo{outpoint:Request["outpoint"];address:string;amount:string;created_finalized_height:string;source:UtxoSource}
export interface CertifiedNativeCase{
  canonical_coins:CapturedUtxo[];
  name:string;descriptor_request:NativeLockRequest;descriptor:NativeLockDescriptor;request:CapturedRequest;
  manifest:TransactionManifest;anchor_response:PrivateAnchor;cut_proof_response:FinalizedCutProofAnswer;
  bridge_responses:FinalityBridge[];presence_response:FinalizedUtxoPresenceResponse;
  verified_head:{chain_id:string;network:"development";finalized:FinalizedCut};
  authority:{account:0;branch:"receive";index:0};
}
export type CertifiedPublicCase=Pick<CertifiedNativeCase,"name"|"manifest"|"anchor_response"|"cut_proof_response"|"bridge_responses"|
  "presence_response"|"verified_head"|"authority"|"canonical_coins">&{wallet_entropy_hex:string};
export interface CertifiedNativeCapture{
  format:1;network:"development";genesis_manifest:string;test_only:string;wallet_entropy_hex:string;cases:CertifiedNativeCase[];public_cases:CertifiedPublicCase[];
}
function object(value:unknown):asserts value is Record<string,unknown>{
  assert.ok(value!==null&&typeof value==="object"&&!Array.isArray(value),"capture must contain an object");
}
/** Data may only come from the real three-process synthetic-node capture, never a bare-root substitute. */
export function readCertifiedNativeCapture():CertifiedNativeCapture{
  const path=process.env["TENRAI_NATIVE_CAPTURE"];
  assert.ok(path&&isAbsolute(path),"Generate --mode native --capture with e2e-production.mjs, then set absolute TENRAI_NATIVE_CAPTURE.");
  const text=readFileSync(path,"utf8");assert.ok(Buffer.byteLength(text)<=32*1024*1024,"capture exceeds32MiB");
  const value:unknown=JSON.parse(text);object(value);
  assert.equal(value["format"],1);assert.equal(value["network"],"development");
  assert.ok(typeof value["genesis_manifest"]==="string"&&value["genesis_manifest"].length>0);
  assert.ok(typeof value["test_only"]==="string"&&value["test_only"].includes("synthetic"));
  assert.ok(typeof value["wallet_entropy_hex"]==="string"&&/^[0-9a-f]{64}$/.test(value["wallet_entropy_hex"]));
  const cases=value["cases"];assert.ok(Array.isArray(cases)&&cases.length>=8&&cases.length<=32);
  const names=new Set<string>();
  for(const entry of cases){
    object(entry);assert.ok(typeof entry["name"]==="string"&&!names.has(entry["name"]));names.add(entry["name"]);
    assert.ok(Array.isArray(entry["canonical_coins"])&&entry["canonical_coins"].length===1);
    for(const field of ["descriptor_request","descriptor","request","manifest","anchor_response","cut_proof_response",
      "presence_response","verified_head","authority"])object(entry[field]);
    assert.ok(Array.isArray(entry["bridge_responses"])&&entry["bridge_responses"].length<=128);
    const request=entry["request"];object(request);
    assert.ok(request["maxFee"]===undefined||typeof request["maxFee"]==="string"&&/^[1-9][0-9]{0,38}$/.test(request["maxFee"]));
  }
  for(const name of ["htlc-claim","htlc-refund","timelock","hash-1","hash-31","hash-32","hash-33","hash-64","timelock-before","htlc-refund-before"])
    assert.ok(names.has(name),"capture missing "+name);
  assert.ok(Array.isArray(value["public_cases"])&&value["public_cases"].length===1,"capture actual ordinary selected inputs too");
  const ordinary=value["public_cases"][0];object(ordinary);
  assert.equal(ordinary["name"],"ordinary-single");assert.ok(Array.isArray(ordinary["canonical_coins"])&&ordinary["canonical_coins"].length===1);
  assert.ok(typeof ordinary["wallet_entropy_hex"]==="string"&&/^[0-9a-f]{64}$/.test(ordinary["wallet_entropy_hex"]));
  // The runtime WASM must still validate every manifest, QC, bridge, record and owner below.
  return value as unknown as CertifiedNativeCapture;
}
export function capturedNativeRequest(entry:CertifiedNativeCase):Request{
  const {maxFee,...request}=entry.request;
  return {...request,...(maxFee===undefined?{}:{maxFee:BigInt(maxFee)})};
}
export function capturedProofClient(entry:CertifiedPublicCase|CertifiedNativeCase,mutatePresence?:(answer:FinalizedUtxoPresenceResponse)=>void){
  let bridge=0,presenceReads=0,submissions=0;
  const routes:Record<string,Handler>={
    "GET /v1/transactions/manifest":()=>json(entry.manifest),
    "GET /v1/private/anchor":()=>json(entry.anchor_response),
    ["GET /v1/finality/cuts/"+entry.cut_proof_response.height]:()=>json(entry.cut_proof_response),
    "GET /v1/finality/bridge":()=>{
      const next=entry.bridge_responses[bridge++];assert.ok(next,"no captured bridge for the actual verifier request");return json(next);
    },
    "POST /v1/proofs/utxo-presence":({body})=>{
      assert.deepEqual(body,{api_version:1,anchor:entry.verified_head.finalized,outpoints:entry.canonical_coins.map(row=>row.outpoint)});
      presenceReads++;const answer=structuredClone(entry.presence_response);mutatePresence?.(answer);return json(answer);
    },
    "POST /v1/transactions":()=>{submissions++;return apiError(503,"unavailable","offline proof fixture cannot POST");},
  };
  const head=entry.verified_head,info:NodeInfo={api_version:1,network:"development",chain_id:head.chain_id,
    protocol_version:entry.manifest.protocol_version,params_hash:entry.manifest.params_hash,node_version:"certified-capture",
    identity:"00".repeat(32),storage_mode:"full",history_floor:0,address_index_height:head.finalized.height,
    finalized:head.finalized,started_at_millis:0};
  routes["GET /v1/node/info"]=()=>json(info);
  const transport=routedFetch(routes);
  return {client:new TenraiClient({url:"http://certified-capture.invalid",target:"node",fetch:transport.fetch,retries:0}),
    counts:()=>({presenceReads,submissions}),seen:transport.seen,routes};
}
export function capturedRecord(row:CapturedUtxo){
  const height=Number(row.created_finalized_height);
  assert.ok(Number.isSafeInteger(height)&&height>=0,"fixture creation height must be safe");
  return {outpoint:row.outpoint,amount:row.amount,created_finalized_height:height,source:row.source};
}
export function capturedNativeClient(entry:CertifiedNativeCase,mutatePresence?:(answer:FinalizedUtxoPresenceResponse)=>void){
  const fixture=capturedProofClient(entry,mutatePresence);
  fixture.routes["GET /v1/address/"+entry.descriptor.address+"/utxos"]=()=>json({api_version:1,network:"development",
    address:entry.descriptor.address,anchor:entry.verified_head.finalized,utxos:entry.canonical_coins.map(capturedRecord),next_cursor:null});
  return fixture;
}
export async function capturedNativeWallet(capture:CertifiedNativeCapture,durable=false){
  const wasm=await protocolBindings();
  const entropy=Uint8Array.from(Buffer.from(capture.wallet_entropy_hex,"hex"));
  try{
    return await Wallet.fromMnemonic(wasm.mnemonicFromEntropy(entropy),{network:"development",genesisManifest:capture.genesis_manifest,
      publicCoinStore:testPersistentPublicCoins,finalityStore:await testFinalityGuard(),
      ...(durable?{privateStore:async()=>durableCapturedOptions(capture.cases[0]!.verified_head.chain_id,capture.genesis_manifest)}:{})});
  }finally{entropy.fill(0);}
}
