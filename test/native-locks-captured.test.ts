import assert from "node:assert/strict";
import test from "node:test";
import {NativeLockSession} from "../src/wallet/native-locks.ts";
import {protocolBindings} from "../src/wallet/runtime.ts";
import {readCertifiedNativeCapture,capturedNativeRequest,capturedNativeClient,capturedNativeWallet} from "./support/certified-native-capture.ts";

const bytes=(text:string)=>Uint8Array.from(Buffer.from(text,"hex"));
test("captured three-node QCs authorize every supported native branch with the actual owner and WASM",{timeout:180000},async()=>{
  const capture=readCertifiedNativeCapture(),wasm=await protocolBindings();
  for(const entry of capture.cases.filter(row=>!row.name.endsWith("-before"))){
    const wallet=await capturedNativeWallet(capture,true),fixture=capturedNativeClient(entry);
    try{
      assert.equal(entry.authority.account,0);assert.equal(entry.authority.branch,"receive");assert.equal(entry.authority.index,0);
      const session=await NativeLockSession.fromManifest(entry.manifest);
      assert.deepEqual(session.create(entry.descriptor_request),entry.descriptor,entry.name);
      const request=capturedNativeRequest(entry),review=await wallet.reviewNativeLockSpend(session,fixture.client,request);
      const from=BigInt(entry.verified_head.finalized.height)+1n;
      assert.equal(review.validFrom,from);assert.ok(Object.isFrozen(review));
      assert.ok(review.inputAmount>0n&&review.fee>0n&&review.amount>0n);
      assert.equal(review.amount+review.fee,review.inputAmount);
      if(request.maxFee!==undefined)assert.ok(review.fee<=request.maxFee);
      if(entry.descriptor.type==="htlc"){
        const boundary=BigInt(entry.descriptor.refund_height!);
        if(request.branch==="claim")assert.ok(review.validUntil<boundary);
        else assert.ok(review.validFrom>=boundary);
      }else if(entry.descriptor.type==="timelock")assert.ok(from>=BigInt(entry.descriptor.unlock_height!));
      else assert.equal(review.preimageBytes,(request.preimageHex?.length??0)/2);
      const forged={...review};
      await assert.rejects(session.signSpend(forged,wallet.multisigMemberPublicKey(),()=>{throw new Error("forged review reached signing");}),/review/);
      const signed=await wallet.signNativeLockSpend(session,review);
      assert.equal(signed.transactionId,review.transactionId);assert.equal(signed.amount+signed.fee,review.inputAmount);
      const quote=JSON.parse(wasm.inspectTransaction(bytes(signed.wireHex),session.transactionManifest(review)))as{minimum_fee:string};
      assert.equal(signed.fee,BigInt(quote.minimum_fee),"the genuine native fee must equal the canonical quote");
      wasm.verifyTransaction(bytes(signed.wireHex),JSON.stringify([{address:entry.descriptor.address,amount:review.inputAmount.toString()}]),
        undefined,session.transactionManifest(review));
      await assert.rejects(session.signSpend(review,wallet.multisigMemberPublicKey(),()=>{throw new Error("no signing key");}),/no signing key/);
      assert.equal((await wallet.signNativeLockSpend(session,review)).wireHex,signed.wireHex);
      assert.equal(fixture.counts().submissions,0,"offline capture replay never broadcasts a claim or a preimage");
    }finally{await wallet.close();}
  }
});
test("a genuine reviewed claim rejects later LOW-record and unsigned-root poisons before callback or POST",{timeout:60000},async()=>{
  const capture=readCertifiedNativeCapture(),entry=capture.cases.find(row=>row.name==="htlc-claim");assert.ok(entry);
  let mode:"honest"|"low"|"root"="honest",signatures=0;
  const fixture=capturedNativeClient(entry,answer=>{
    if(mode==="honest")return;
    const row=answer.proofs[0];assert.ok(row&&typeof row.record==="string");assert.match(row.record,/^[0-9a-f]{236}$/);
    if(mode==="low")row.record=row.record.slice(0,104)+"1".padStart(32,"0")+row.record.slice(136);
    else answer.anchor={...answer.anchor,state_root:"00".repeat(48)};
  });
  const wallet=await capturedNativeWallet(capture,true);
  try{
    const session=await NativeLockSession.fromManifest(entry.manifest);
    const review=await wallet.reviewNativeLockSpend(session,fixture.client,capturedNativeRequest(entry));
    for(const poison of ["low","root"]as const){
      mode=poison;
      await assert.rejects(session.signSpend(review,wallet.multisigMemberPublicKey(),()=>{
        signatures++;throw new Error("a poisoned current presence proof reached the signature callback");
      }));
      assert.equal(signatures,0);assert.equal(fixture.counts().submissions,0);
    }
    mode="honest";
    const signed=await wallet.signNativeLockSpend(session,review);
    assert.equal(signed.amount+signed.fee,review.inputAmount,"unverified poisons must not persist a genuine-fork halt");
    assert.equal(fixture.counts().submissions,0);
  }finally{await wallet.close();}
});
