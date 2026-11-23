import { required } from "./browser-model-types.mjs";
import assert from "node:assert/strict";
/** Provider scheduling with a real opaque WASM CC codec; no transaction proof/closure claims. */
/** @param {any} test @param {any} context @param {any} provider */
export function opaqueCoinProviderCases(test,context,provider){
  test("opaque WASM CC bytes authenticate durable rows across reopen and refuse another account",async()=>{
    const owned=await context();
    try{
      await provider(async (/** @type {(scope:string)=>Promise<import("../../src/wallet/public-coin-persistent-types.ts").PersistentPublicCoinStore>} */factory)=>{
        const store=await factory(owned.codec.scope);
        assert.equal(await store.recover(owned.codec),null);
        await store.reset('{"phase":"base","after":null}',owned.codec);
        const rows=[{address:"a",transactionId:"01".repeat(48),outputIndex:0,amount:7n,height:3},
          {address:"a",transactionId:"02".repeat(48),outputIndex:1,amount:11n,height:4}];
        const saved=await store.commitPage(rows.map(coin=>({kind:/** @type {const} */("put"),coin})),'{"phase":"base","after":"durable-prefix"}',owned.codec);
        await store.close();
        const sealed=owned.codec.seal(saved);
        assert.throws(()=>owned.other.open(sealed));
        const next=await factory(owned.codec.scope);
        assert.deepEqual(await next.recover(owned.codec),saved);
        assert.deepEqual((await next.page({limit:256})).coins,rows);
        assert.equal(saved.totalAtoms,"18");assert.equal(saved.coinCount,2);
        const tampered=sealed.slice();const last=tampered.length-1;if(last<0)throw new Error("Missing sealed fixture bytes");tampered[last]=required(tampered[last],"sealed fixture byte")^1;assert.throws(()=>owned.codec.open(tampered));
        await next.close();
      });
    }finally{owned.close();}
  });
}
