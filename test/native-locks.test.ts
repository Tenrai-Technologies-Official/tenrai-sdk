import assert from "node:assert/strict";
import test from "node:test";
import {NativeLockSession} from "../src/wallet/native-locks.ts";
import {protocolBindings} from "../src/wallet/runtime.ts";
import type {FinalizedUtxoPresenceResponse} from "../src/types/mempool.ts";
import {readCertifiedNativeCapture,capturedNativeRequest,capturedNativeClient,capturedNativeWallet} from "./support/certified-native-capture.ts";

async function setup(name="htlc-claim",mutate?:(answer:FinalizedUtxoPresenceResponse)=>void){
  const capture=readCertifiedNativeCapture(),entry=capture.cases.find(row=>row.name===name);assert.ok(entry,"missing genuine "+name);
  const wallet=await capturedNativeWallet(capture,true),session=await NativeLockSession.fromManifest(entry.manifest);
  return {...capturedNativeClient(entry,mutate),entry,wallet,session,request:capturedNativeRequest(entry),close:()=>wallet.close()};
}
const bytes=(text:string)=>Uint8Array.from(Buffer.from(text,"hex"));
test("HTLC claim clips its signed interval strictly before the refund cut",async()=>{
  const f=await setup();
  try{
    const review=await f.wallet.reviewNativeLockSpend(f.session,f.client,f.request),boundary=BigInt(f.entry.descriptor.refund_height!);
    assert.equal(review.validFrom,BigInt(f.entry.verified_head.finalized.height)+1n);
    const protocolEnd=review.validFrom+BigInt(f.entry.manifest.max_validity_cuts)-1n;
    assert.equal(review.validUntil,protocolEnd<boundary?protocolEnd:boundary-1n);
    assert.ok(review.fee>0n);assert.equal(review.amount+review.fee,review.inputAmount);assert.ok(Object.isFrozen(review));
    await assert.rejects(f.session.signSpend({...review},f.wallet.multisigMemberPublicKey(),()=>{throw new Error("forged review reached signing");}),/review/);
    const wasm=await protocolBindings(),wrong=new wasm.WalletRoot(new Uint8Array(32).fill(197),"");
    try{
      await assert.rejects(f.session.signSpend(review,wrong.derivePublicKey("0","receive","0"),()=>{throw new Error("wrong owner reached signing");}),/does not own/);
    }finally{wrong.free();}
    const signed=await f.wallet.signNativeLockSpend(f.session,review);
    assert.equal(signed.transactionId,review.transactionId);
    const inspected=JSON.parse(wasm.inspectTransaction(bytes(signed.wireHex),f.session.transactionManifest(review)))as{minimum_fee:string;witnesses:{preimage_hex:string}[]};
    assert.equal(signed.fee,BigInt(inspected.minimum_fee));
    assert.equal(inspected.witnesses[0]?.preimage_hex,f.request.preimageHex);
    await assert.rejects(f.session.signSpend(review,f.wallet.multisigMemberPublicKey(),()=>{throw new Error("no signing key");}),/no signing key/);
    assert.equal((await f.wallet.signNativeLockSpend(f.session,review)).wireHex,signed.wireHex);
    assert.equal(f.wallet.openTransfers()[0]?.wireHex,signed.wireHex);assert.equal(f.wallet.openTransfers()[0]?.exported,true);
    assert.equal(f.counts().submissions,0);
  }finally{await f.close();}
});
test("HTLC claim and refund windows meet without overlap at the boundary",async()=>{
  const before=await setup("htlc-refund-before"),after=await setup("htlc-refund");
  try{
    assert.equal(before.entry.descriptor.descriptor_hex,after.entry.descriptor.descriptor_hex);
    await assert.rejects(before.wallet.reviewNativeLockSpend(before.session,before.client,before.request),/not opened/);
    await assert.rejects(after.wallet.reviewNativeLockSpend(after.session,after.client,{...after.request,branch:"claim",preimageHex:"83".repeat(32)}),/has ended/);
    const refund=await after.wallet.reviewNativeLockSpend(after.session,after.client,after.request);
    assert.ok(refund.validFrom>=BigInt(after.entry.descriptor.refund_height!));
    assert.equal(refund.authorityAddress,after.entry.descriptor.refund_address);
    await assert.rejects(after.wallet.reviewNativeLockSpend(after.session,after.client,{...after.request,preimageHex:"01"}),/preimage/);
  }finally{await before.close();await after.close();}
});
test("timelocks use the next finalized height and forbid arbitrary preimages and refund branches",async()=>{
  const before=await setup("timelock-before"),after=await setup("timelock");
  try{
    assert.equal(before.entry.descriptor.descriptor_hex,after.entry.descriptor.descriptor_hex);
    await assert.rejects(before.wallet.reviewNativeLockSpend(before.session,before.client,before.request),/not open/);
    const review=await after.wallet.reviewNativeLockSpend(after.session,after.client,after.request);
    assert.equal(review.validFrom,BigInt(after.entry.verified_head.finalized.height)+1n);
    assert.ok(review.validFrom>=BigInt(after.entry.descriptor.unlock_height!));
    await assert.rejects(after.wallet.reviewNativeLockSpend(after.session,after.client,{...after.request,preimageHex:"01"}),/preimage/);
    await assert.rejects(after.wallet.reviewNativeLockSpend(after.session,after.client,{...after.request,branch:"refund"}),/only an HTLC/);
  }finally{await before.close();await after.close();}
});
test("hashlocks check the raw-byte SHA-256 secret, preimage bounds and fee cap before signing",async()=>{
  const f=await setup("hash-32");
  try{
    await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,{...f.request,preimageHex:"010204"}),/preimage/);
    await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,{...f.request,preimageHex:""}),{name:"TypeError",message:/bounded canonical lowercase hex/});
    await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,{...f.request,preimageHex:"01".repeat(65)}),/hex/);
    const honest=await f.wallet.reviewNativeLockSpend(f.session,f.client,f.request);assert.ok(honest.fee>1n);
    await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,{...f.request,maxFee:honest.fee-1n}),/maximum/);
    assert.equal(f.session.hash("616263"),"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.equal(f.counts().submissions,0);
  }finally{await f.close();}
});
test("the finalized proof must name the watched native lock and a missing output is never signed",async()=>{
  for(const poison of ["lock","missing"]as const){
    let signatures=0,active=false;
    const f=await setup("htlc-claim",answer=>{
      if(!active)return;
      const row=answer.proofs[0];assert.ok(row&&typeof row.record==="string");
      row.record=poison==="missing"?null:row.record.slice(0,136)+"01"+"00".repeat(40)+row.record.slice(218);
    });
    try{
      const review=await f.wallet.reviewNativeLockSpend(f.session,f.client,f.request);active=true;
      await assert.rejects(f.session.signSpend(review,f.wallet.multisigMemberPublicKey(),()=>{
        signatures++;throw new Error("poison reached signing");
      }));
      assert.equal(signatures,0);assert.equal(f.counts().submissions,0);
    }finally{await f.close();}
  }
});
test("atom amounts keep all128 bits in the unsigned body codec without a floating point conversion",async()=>{
  const f=await setup("hash-32");
  try{
    // This is a codec invariant, not a claim that a2^80 coin exists in the certified state.
    const wasm=await protocolBindings(),amount=(1n<<80n)+123n,from=BigInt(f.entry.verified_head.finalized.height)+1n;
    const body=wasm.encodeTransactionBody(JSON.stringify({valid_from_height:from.toString(),valid_until_height:(from+1n).toString(),
      inputs:[{transaction_id:f.request.outpoint.transaction_id,output_index:String(f.request.outpoint.output_index)}],
      outputs:[{address:f.request.destination,amount:amount.toString()}]}),JSON.stringify(f.entry.manifest));
    const inspected=JSON.parse(wasm.inspectTransactionBody(body,JSON.stringify(f.entry.manifest)))as{outputs:{amount:string}[]};
    assert.equal(inspected.outputs[0]?.amount,amount.toString());
  }finally{await f.close();}
});
test("spending one proved outpoint never scans an address that may have many dust outputs",async()=>{
  const f=await setup("hash-32");
  try{
    f.client.address.utxos=async()=>{throw new Error("a complete address scan is unavailable");};
    const review=await f.wallet.reviewNativeLockSpend(f.session,f.client,f.request);
    assert.equal(review.inputAmount,BigInt(f.entry.canonical_coins[0]!.amount));
    await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,{...f.request,outpoint:{...f.request.outpoint,output_index:0x1_0000_0000}}),{name:"RangeError",message:/output_index must be a whole number from 0 to 4294967295/});
    assert.equal(f.counts().submissions,0);
  }finally{await f.close();}
});
test("a lock watch rejects a moving finalized snapshot instead of mixing pages",async()=>{
  const f=await setup();
  try{
    const initial=await f.client.address.utxos(f.entry.descriptor.address);let calls=0;
    f.client.address.utxos=async()=>calls++===0?{...initial,next_cursor:"01"}
      :{...initial,anchor:{...initial.anchor,height:initial.anchor.height+1},next_cursor:null};
    await assert.rejects(f.session.watch(f.client,f.entry.descriptor.descriptor_hex),/snapshot changed/);
  }finally{await f.close();}
});
test("a lock watch rejects duplicate outputs and cyclic cursors",async()=>{
  const f=await setup();
  try{
    const initial=await f.client.address.utxos(f.entry.descriptor.address);
    f.client.address.utxos=async()=>({...initial,utxos:[...initial.utxos,...initial.utxos]});
    await assert.rejects(f.session.watch(f.client,f.entry.descriptor.descriptor_hex),/duplicate/);
    let calls=0;f.client.address.utxos=async()=>({...initial,utxos:calls++===0?initial.utxos:[],next_cursor:"01"});
    await assert.rejects(f.session.watch(f.client,f.entry.descriptor.descriptor_hex),/pagination/);
  }finally{await f.close();}
});
test("HTLC claims reject matching-hash secrets of1,31,33 or64 bytes before any network request",async()=>{
  const f=await setup();
  try{
    for(const length of [1,31,33,64]){
      assert.equal(f.entry.descriptor_request.type,"htlc");const preimage="ab".repeat(length);
      const descriptor=f.session.create({...f.entry.descriptor_request,type:"htlc",
        claim_address:f.entry.descriptor.claim_address!,refund_address:f.entry.descriptor.refund_address!,
        refund_height:f.entry.descriptor.refund_height!,hash_hex:f.session.hash(preimage)});
      assert.equal(descriptor.hash_hex,f.session.hash(preimage));
      f.client.transactions.manifest=async()=>{throw new Error("invalid HTLC secret must be rejected before network");};
      await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,{...f.request,descriptorHex:descriptor.descriptor_hex,preimageHex:preimage}),/exactly32 bytes|exactly 32 bytes/);
    }
  }finally{await f.close();}
});
test("standalone hashlocks retain matching-hash secrets of1,31,33 and64 bytes",async()=>{
  for(const length of [1,31,33,64]){
    const f=await setup("hash-"+length);
    try{
      assert.equal(f.session.hash(f.request.preimageHex!),f.entry.descriptor.hash_hex);
      assert.equal((await f.wallet.reviewNativeLockSpend(f.session,f.client,f.request)).preimageBytes,length);
    }finally{await f.close();}
  }
});
test("native sessions reject a changed consensus parameters hash before proving or signing",async()=>{
  const f=await setup();
  try{
    f.client.transactions.manifest=async()=>({...f.entry.manifest,params_hash:"ef".repeat(48)});
    await assert.rejects(f.wallet.reviewNativeLockSpend(f.session,f.client,f.request),/chain rules changed/);
    assert.equal(f.counts().presenceReads,0);assert.equal(f.counts().submissions,0);
  }finally{await f.close();}
});
