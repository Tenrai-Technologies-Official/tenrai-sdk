import assert from "node:assert/strict";
import test from "node:test";
import { protocolBindings } from "../src/wallet/runtime.ts";
import { Wallet } from "../src/wallet/index.ts";
import { managedWallet, testnetGenesis } from "./support/managed-wallet.ts";
import { testFinalityGuard, testPersistentPublicCoins } from "./support/persistent-public-inventory.ts";
import { MNEMONIC, direct, manifest, mergingNode, node } from "./support/wallet.ts";

test("a delayed compound confirmation cannot overwrite a concurrent send's input owner",{timeout:30000},async()=>{
  const wallet=await managedWallet(MNEMONIC,{network:"testnet",publicCoinStore:testPersistentPublicCoins});
  try{
    const {routes,state}=await mergingNode(wallet,Array.from({length:30},()=>10_000_000n)),client=direct(routes);
    let release!:()=>void,confirmStarted!:()=>void;
    const confirmed=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{confirmStarted=resolve;});
    const merging=wallet.mergeFor(client,{to:wallet.address(5),amount:250_000_000n},{confirm:async()=>{confirmStarted();await confirmed;return true;}});
    void merging.catch(()=>{});await started;
    const payment=await wallet.send(client,{to:wallet.address(6),amount:1_000_000n});
    release();await assert.rejects(merging,/holds a selected input/);
    assert.equal(state.sent,1,"no second conflicting signed compound was POSTed");
    const kept=wallet.openTransfers();assert.equal(kept.length,1);assert.equal(kept[0]?.transactionId,payment.transactionId);
  }finally{await wallet.close();}
});

test("two genuinely signed conflicting recovery artifacts cannot partially replace reservations",{timeout:30000},async()=>{
  // Explicit recovery import is for a wallet without a durable journal.
  const wallet=await Wallet.fromMnemonic(MNEMONIC,{network:"testnet",publicCoinStore:testPersistentPublicCoins,
    genesisManifest:testnetGenesis,finalityStore:await testFinalityGuard()});
  try{
    const client=direct(node(wallet,{coins:[300_000_000n]})),wasm=await protocolBindings();
    const exported=async(to:number,amount:bigint)=>{
      const signer=await managedWallet(MNEMONIC,{network:"testnet",publicCoinStore:testPersistentPublicCoins});
      try{return await signer.exportSigned(await signer.prepare(direct(node(signer,{coins:[300_000_000n]})),{to:signer.address(to),amount}));}
      finally{await signer.close();}
    };
    const first=await exported(5,10_000_000n),second=await exported(6,11_000_000n);
    const canonical=wasm.validateManifest(JSON.stringify(manifest));
    const frame=(prepared:typeof first)=>{
      const bytes=Uint8Array.from(Buffer.from(prepared.wireHex,"hex"));
      const view=JSON.parse(wasm.inspectTransaction(bytes,canonical)) as {body:{inputs:{transaction_id:string;output_index:string}[]}};
      return {transactionId:prepared.transactionId,wireHex:prepared.wireHex,manifest:canonical,validUntil:prepared.validUntil,sentAt:1,
        spends:view.body.inputs.map(input=>({key:input.transaction_id+":"+input.output_index,address:wallet.address(0)}))};
    };
    assert.throws(()=>wallet.keepOpen([frame(first),frame(second)]),/another owner/);
    assert.equal(wallet.openTransfers().length,0,"atomic recovery did not retain a prefix");
    const usable=await wallet.prepare(client,{to:wallet.address(7),amount:12_000_000n});
    assert.equal(usable.inputs,1,"failed recovery did not leave hidden prefix holds");
    wallet.keepOpen([frame(first)]);
    await assert.rejects(wallet.prepare(client,{to:wallet.address(7),amount:12_000_000n}),/Not enough|not enough|insufficient/);
  }finally{await wallet.close();}
});
