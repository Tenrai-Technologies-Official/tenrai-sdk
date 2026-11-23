import test from "node:test";
import assert from "node:assert/strict";
import {NativeLockSession} from "../src/wallet/native-locks.ts";
import type {TransactionManifest} from "../src/types/transaction.ts";
import type {TenraiClient} from "../src/client.ts";
import type {PublicSendEvidence} from "../src/wallet/public-send-evidence.ts";
import document from "./fixtures/manifest-testnet.json" with {type:"json"};
test("a low unsigned conditional record or forged checked-result object cannot reach a claim signature",async()=>{
  let signatures=0,quotes=0;
  const snapshot={...document,protocol_version:2}as TransactionManifest;
  const descriptor={type:"hashlock",descriptor_hex:"0102"+"00".repeat(73),lock_hex:"03"+"00".repeat(40),
    address:"ttrai1condition",owner_address:"ttrai1owner",hash_hex:"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"};
  // These stubs permit descriptor planning only; every cryptographic acceptance/signing route throws.
  const bindings={validateManifest:(text:string)=>text,parseAddress:(text:string)=>text,
    inspectNativeLock:()=>JSON.stringify(descriptor),nativeLockAddress:()=>descriptor.address,
    createNativeLock:()=>JSON.stringify(descriptor),addressFromPublicKey:()=>descriptor.owner_address,
    encodeNativeWitness:()=>{throw new Error("no unchecked witness");},
    quoteNativeTransaction:()=>{quotes++;throw new Error("no unchecked quote");},
    nativeLockSigningMessage:()=>{signatures++;throw new Error("no unchecked signature");},
    readFinalizedUtxoSelection:()=>{throw new Error("no permissive proof verifier");}};
  const Constructor=NativeLockSession as unknown as new(wasm:unknown,manifest:TransactionManifest)=>NativeLockSession;
  const session=new Constructor(bindings,snapshot);
  const point={transaction_id:"42".repeat(48),output_index:0};
  const client={transactions:{manifest:async()=>snapshot}}as unknown as TenraiClient;
  const request={descriptorHex:descriptor.descriptor_hex,branch:"claim"as const,preimageHex:"616263",outpoint:point,destination:"ttrai1receiver"};
  await assert.rejects(session.prepareSpend(client,request),/wallet.reviewNativeLockSpend/);
  const forgedOwner={state:{assertOpen(){}},readNativeInput:async()=>({amount:"1",address:descriptor.address,outpoint:point}),
    ready:async()=>{throw new Error("unsigned state must never become ready");}}as unknown as PublicSendEvidence;
  await assert.rejects(session.prepareSpend(client,request,forgedOwner),/certified proof/);
  assert.equal(quotes,0);assert.equal(signatures,0);
});
