import assert from "node:assert/strict";
import {Wallet} from "../../src/wallet/wallet.ts";
import {protocolBindings} from "../../src/wallet/runtime.ts";
import {durableCapturedOptions} from "./durable-captured-wallet.ts";
import {testFinalityGuard,testPersistentPublicCoins} from "./persistent-public-inventory.ts";
import {json,apiError} from "./fetch.ts";
import {readCertifiedNativeCapture,capturedProofClient,capturedRecord,type CertifiedPublicCase} from "./certified-native-capture.ts";
import type {FinalizedUtxoPresenceResponse} from "../../src/types/mempool.ts";

/** Advisory discovery selects an actual captured owner input; only genuine proof bytes can authorize signing. */
export async function certifiedPublicFixture(options:{advisoryAmount?:bigint;recentPublicCoins?:boolean;mutatePresence?:(answer:FinalizedUtxoPresenceResponse)=>void}={}){
  const capture=readCertifiedNativeCapture(),entry:CertifiedPublicCase=capture.public_cases[0]!;
  const wasm=await protocolBindings(),entropy=Uint8Array.from(Buffer.from(entry.wallet_entropy_hex,"hex"));
  const durable=await durableCapturedOptions(entry.verified_head.chain_id,capture.genesis_manifest);
  let wallet:Wallet;
  try{wallet=await Wallet.fromMnemonic(wasm.mnemonicFromEntropy(entropy),{network:"development",genesisManifest:capture.genesis_manifest,
    ...(options.recentPublicCoins ? { recentPublicCoins: true } : {}), publicCoinStore:testPersistentPublicCoins,finalityStore:await testFinalityGuard(),privateStore:async()=>durable});}
  finally{entropy.fill(0);}
  const fixture=capturedProofClient(entry,options.mutatePresence),owner=wallet.address();
  assert.equal(entry.canonical_coins.length,1);assert.equal(entry.canonical_coins[0]?.address,owner);
  const height=entry.verified_head.finalized.height,actual=entry.canonical_coins[0]!,amount=BigInt(actual.amount);
  assert.ok(amount>0n);const shown=options.advisoryAmount??amount;assert.ok(shown>0n);
  const addresses=(body:unknown)=>{
    assert.ok(body&&typeof body==="object"&&"addresses"in body);
    const rows=body.addresses;assert.ok(Array.isArray(rows)&&rows.every(value=>typeof value==="string"));return rows as string[];
  };
  fixture.routes["POST /v1/address/balances"]=({body})=>json({api_version:1,indexed_height:height,
    balances:addresses(body).map(address=>({address,balance:address===owner?shown.toString():"0",utxos:address===owner?1:0}))});
  fixture.routes["POST /v1/address/changes"]=({body})=>json({api_version:1,
    after_height:(body as{after_height:number}).after_height,indexed_height:height,changes:[],resync:[]});
  fixture.routes["GET /v1/address/"+owner+"/utxos"]=()=>json({api_version:1,network:"development",address:owner,
    anchor:entry.verified_head.finalized,utxos:[{...capturedRecord(actual),amount:shown.toString()}],next_cursor:null});
  fixture.routes["POST /v1/address/history-range"]=({body})=>{
    const range=body as{at_height:number;addresses:{address:string;after_height:number}[]};
    assert.equal(range.at_height,height);assert.ok(range.addresses.every(row=>row.after_height===height),
      "this selected-input fixture does not invent historical delta events");
    return json({api_version:1,at_height:height,indexed_height:height,history_from:0,
      events:[],completed:range.addresses.map(row=>row.address),next_cursor:null});
  };
  fixture.routes["POST /v1/keys/registered"]=()=>apiError(404,"not_found","use actual inline keys");
  fixture.routes["GET /v1/fees/estimate"]=()=>apiError(404,"not_found","explicit canonical minimum only");
  return {...fixture,entry,wallet,wasm,amount,close:()=>wallet.close()};
}
