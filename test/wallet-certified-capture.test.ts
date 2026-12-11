import assert from "node:assert/strict";
import test from "node:test";
import {certifiedPublicFixture} from "./support/certified-public-capture.ts";
import {readCertifiedNativeCapture} from "./support/certified-native-capture.ts";
import {json} from "./support/fetch.ts";

const bytes=(text:string)=>Uint8Array.from(Buffer.from(text,"hex"));
test("an ordinary Wallet.prepare binds an actual direct input to captured genuine QC and preserves exact monetary totals",{timeout:60000},async()=>{
  const f=await certifiedPublicFixture();
  try{
    const payment=f.amount/4n;assert.ok(payment>0n);
    const prepared=await f.wallet.prepare(f.client,{to:f.wallet.address(5),amount:payment,feePerMass:BigInt(f.entry.manifest.minimum_fee_per_mass),payload:"captured invoice"});
    assert.equal(prepared.inputs,1);assert.equal(prepared.amount,payment);
    assert.equal(prepared.amount+prepared.fee+prepared.change,f.amount);assert.ok(prepared.fee>0n);
    assert.equal(prepared.validUntil,BigInt(f.entry.verified_head.finalized.height)+BigInt(Math.min(1800,f.entry.manifest.max_validity_cuts)));
    const coin=f.entry.canonical_coins[0]!;
    assert.equal("wireHex" in prepared,false);assert.equal(f.wallet.openTransfers().length,0);
    const signed=await f.wallet.exportSigned(prepared);
    f.wasm.verifyTransaction(bytes(signed.wireHex),JSON.stringify([{address:coin.address,amount:coin.amount}]),undefined,JSON.stringify(f.entry.manifest));
    assert.equal(f.wallet.openTransfers()[0]?.exported,true);
    assert.equal(f.counts().presenceReads,1);assert.equal(f.counts().submissions,0);
  }finally{await f.close();}
});
test("a lost managed POST durably retains its exact genuine original and cannot trigger a second conflicting send",{timeout:60000},async()=>{
  const f=await certifiedPublicFixture();let posts=0;
  try{
    f.routes["POST /v1/transactions"]=()=>{posts++;throw new TypeError("captured response was lost after possible admission");};
    const amount=f.amount/4n,request={to:f.wallet.address(5),amount,feePerMass:BigInt(f.entry.manifest.minimum_fee_per_mass)};
    await assert.rejects(f.wallet.send(f.client,request),{code:"unconfirmed"});
    const original=f.wallet.openTransfers()[0];assert.ok(original);assert.equal(posts,1);
    await assert.rejects(f.wallet.send(f.client,{...request,to:f.wallet.address(6)}),/Not enough|not enough|insufficient|held/);
    assert.equal(posts,1);assert.equal(f.wallet.openTransfers()[0]?.wireHex,original.wireHex);
  }finally{await f.close();}
});
test("LOW or HIGH advisory input amounts never authorize an ordinary signature under the genuine certified root",{timeout:60000},async(t)=>{
  const amount=BigInt(readCertifiedNativeCapture().public_cases[0]!.canonical_coins[0]!.amount);
  for(const shown of [amount-1n,amount+1n]){
    assert.ok(shown>0n);const f=await certifiedPublicFixture({advisoryAmount:shown});let signatures=0;
    try{
      const original=f.wasm.WalletRoot.prototype.sign;
      const instrument=t.mock.method(f.wasm.WalletRoot.prototype,"sign",function(this:InstanceType<typeof f.wasm.WalletRoot>,...args:Parameters<typeof original>){
        signatures++;return original.apply(this,args);
      });
      try{await assert.rejects(f.wallet.prepare(f.client,{to:f.wallet.address(5),amount:shown/4n,feePerMass:BigInt(f.entry.manifest.minimum_fee_per_mass)}));}
      finally{instrument.mock.restore();}
      assert.equal(signatures,0);assert.equal(f.counts().submissions,0);assert.equal(f.wallet.openTransfers().length,0);
    }finally{await f.close();}
  }
});
test("malformed QC/presence and a wrong lock never produce a public payment",{timeout:60000},async()=>{
  for(const mode of ["root","lock","cut"]as const){
    let active=false,cutReads=0;
    const f=await certifiedPublicFixture({mutatePresence:answer=>{
      if(!active)return;
      if(mode==="root")answer.anchor={...answer.anchor,state_root:"00".repeat(48)};
      if(mode==="lock"){const row=answer.proofs[0];assert.ok(row&&typeof row.record==="string");
        row.record=row.record.slice(0,136)+"01"+"00".repeat(40)+row.record.slice(218);}
    }});
    try{
      const request={to:f.wallet.address(5),amount:f.amount/4n,feePerMass:BigInt(f.entry.manifest.minimum_fee_per_mass)};
      if(mode==="cut")f.routes["GET /v1/finality/cuts/"+f.entry.cut_proof_response.height]=()=>{
        cutReads++;return json({...f.entry.cut_proof_response,proof:"00"});
      };
      else await f.wallet.prepare(f.client,request);
      active=true;await assert.rejects(f.wallet.prepare(f.client,request));
      if(mode==="cut")assert.ok(cutReads>0,"the actual finality verifier must request the poisoned QC");
      assert.equal(f.counts().submissions,0);assert.equal(f.wallet.openTransfers().length,0);
    }finally{await f.close();}
  }
});
test("an RPC fee-rule poison cannot raise the signed ordinary fee above the locally reconstructed quote",{timeout:60000},async()=>{
  const f=await certifiedPublicFixture();
  try{
    const request={to:f.wallet.address(5),amount:f.amount/4n,feePerMass:BigInt(f.entry.manifest.minimum_fee_per_mass)};
    const baseline=await f.wallet.prepare(f.client,request);
    f.routes["GET /v1/transactions/manifest"]=()=>json({...f.entry.manifest,minimum_fee_per_mass:"999999999999999999"});
    let checked:Awaited<ReturnType<typeof f.wallet.prepare>>|undefined;
    try{checked=await f.wallet.prepare(f.client,request);}catch(error){assert.ok(error instanceof Error);}
    if(checked)assert.equal(checked.fee,baseline.fee,"canonical rule normalization must preserve the actual fee");
    assert.equal(f.counts().submissions,0);
  }finally{await f.close();}
});

test("recent inventory skips the address scan but still certifies each selected output", { timeout: 60_000 }, async () => {
  const f = await certifiedPublicFixture({ recentPublicCoins: true });
  try {
    await f.wallet.balance(f.client);
    let scans = 0;
    const balances = f.routes["POST /v1/address/balances"]!;
    f.routes["POST /v1/address/balances"] = (request) => { scans++; return balances(request); };
    const request = { to: f.wallet.address(5), amount: f.amount / 4n, feePerMass: BigInt(f.entry.manifest.minimum_fee_per_mass) };
    const prepared = await f.wallet.prepare(f.client, request);
    assert.equal(prepared.amount, request.amount);
    assert.equal(scans, 0);
    assert.equal(f.counts().presenceReads, 1);
    await assert.rejects(f.wallet.prepare(f.client, { ...request, amount: f.amount + 1n }));
    assert.ok(scans > 0, "an insufficient cached amount must trigger a fresh scan");
    assert.equal(f.counts().presenceReads, 1);
    assert.equal(f.counts().submissions, 0);
  } finally { await f.close(); }
});
