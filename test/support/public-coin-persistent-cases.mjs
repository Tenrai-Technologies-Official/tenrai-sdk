import { required } from "./browser-model-types.mjs";
/** @typedef {import("../../src/wallet/public-coin-store.ts").PublicCoinPage} CoinPage */
/** @typedef {import("../../src/wallet/public-coin-store.ts").PublicLargestCoinPage} LargestPage */
/** @typedef {import("../../src/wallet/public-coin-store.ts").PublicAmountCursor} AmountCursor */
import {persistentCoinBrowserModel} from "./public-coin-persistent-browser.mjs";
import {coinCheckpointCodec,coin,key} from "./public-coin-persistent-codec.mjs";

const SCOPE="full-wallet:"+"ab".repeat(48)+":chain:"+"12".repeat(48)+":genesis:"+"34".repeat(48)+":account:9";
const initial=JSON.stringify({phase:"base",after:null,ready:false});
/** @param {any} test @param {any} assert @param {any} factory */
export function persistentCoinProviderCases(test,assert,factory){
  /** @param {any} [options] */
  async function opened(options={}){const model=persistentCoinBrowserModel(),codec=coinCheckpointCodec(SCOPE),store=await factory(SCOPE,{...model,...options});
assert.equal(await store.recover(codec),null);
await store.reset(initial,codec);
return {model,codec,store};
}
  test("cold scan survives Wallet.close and reopens its actual partial rows and exact page checkpoint",async()=>{
    const {model,codec,store}=await opened();const rows=Array.from({length:513},(_,i)=>coin(i));
    const progress=JSON.stringify({phase:"base",after:key(required(rows[255],"last durable prefix coin")),target:100,ready:false});
    await store.commitPage(rows.slice(0,256).map((coin)=>({kind:"put",coin})),progress,codec);await store.close();
    const resumed=await factory(SCOPE,model),checkpoint=await resumed.recover(codec);
    assert.equal(checkpoint.progress,progress);assert.equal(checkpoint.coinCount,256);assert.equal((await resumed.page()).coins.length,256);
    for(let at=256;at<rows.length;at+=256)await resumed.commitPage(rows.slice(at,at+256).map((coin)=>({kind:"put",coin})),JSON.stringify({phase:"base",after:key(required(rows[Math.min(at+255,512)],"durable batch end coin")),ready:false}),codec);
    const result=[];
    /** @type {string|undefined} */
    let after;
    do{
      /** @type {CoinPage} */
      const page=await resumed.page({after,limit:31});
      result.push(...page.coins);after=page.nextAfter??undefined;
    }while(after);
    assert.deepEqual(result,rows);await resumed.close();assert.equal(model.held.size,0);
  });
  test("request success cannot advance bookmark or release physical ownership before strict commit",async()=>{
    const {model,codec,store}=await opened(),control=model.holdNextWrite();let acknowledged=false;
    const writing=store.commitPage([{kind:"put",coin:coin(1)}],"{\"after\":1}",codec).then(()=>{acknowledged=true;});
    await control.started;assert.equal(acknowledged,false);const closing=store.close();
    await assert.rejects(factory(SCOPE,model),/already in use/);control.commit();await writing;await closing;
    const next=await factory(SCOPE,model),checkpoint=await next.recover(codec);assert.equal(checkpoint.progress,"{\"after\":1}");assert.equal(checkpoint.coinCount,1);await next.close();
  });
  test("aborted rows and progress roll back together and reopened scan resumes the prior durable page",async()=>{
    const {model,codec,store}=await opened();await store.commitPage([{kind:"put",coin:coin(1)}],"{\"page\":1}",codec);model.abortNextWrite();
    await assert.rejects(store.commitPage([{kind:"put",coin:coin(2)}],"{\"page\":2}",codec));await assert.rejects(store.page(),/incomplete/);await store.close();
    const next=await factory(SCOPE,model),checkpoint=await next.recover(codec);assert.equal(checkpoint.progress,"{\"page\":1}");assert.equal(await next.get(key(coin(2))),null);await next.close();
  });
  test("physical page commit with lost response remains uncertain until reopen, then resumes exact new rows",async()=>{
    const {model,codec,store}=await opened();model.loseNextCommit();
    await assert.rejects(store.commitPage([{kind:"put",coin:coin(3)}],"{\"page\":3}",codec),/acknowledgement lost/);await assert.rejects(store.page(),/incomplete/);await store.close();
    const next=await factory(SCOPE,model),checkpoint=await next.recover(codec);assert.equal(checkpoint.progress,"{\"page\":3}");assert.deepEqual(await next.get(key(coin(3))),coin(3));await next.close();
  });
  test("ordered same-cut received then spent mutation preserves zero balance and the chronological cursor",async()=>{
    const {model,codec,store}=await opened();const before=await store.recover(codec),row=coin(4);
    const after=await store.commitPage([{kind:"put",coin:row},{kind:"remove",key:key(row),address:row.address}],"{\"height\":77,\"kind\":1}",codec);
    assert.equal(after.root,before.root);assert.equal(after.coinCount,0);assert.equal(after.totalAtoms,"0");assert.equal(model.tables.get("nodes").rows.size,0);await store.close();
    const next=await factory(SCOPE,model);assert.deepEqual(await next.recover(codec),after);await next.close();
  });
  test("foreign removal or changed immutable facts aborts every mutation in the page",async()=>{
    for(const invalid of [{kind:"remove",key:key(coin(1)),address:"t1foreign"},{kind:"put",coin:{...coin(1),amount:99n}}]){
      const {model,codec,store}=await opened();const checkpoint=await store.commitPage([{kind:"put",coin:coin(1)}],"{\"page\":1}",codec);
      await assert.rejects(store.commitPage([{kind:"put",coin:coin(2)},invalid],"{\"page\":2}",codec),/foreign|immutable/);await store.close();
      const next=await factory(SCOPE,model);assert.deepEqual(await next.recover(codec),checkpoint);assert.equal(await next.get(key(coin(2))),null);await next.close();
    }
  });
  test("full recovery refuses changed rows, missing hash nodes, wrong envelope and wrong bucket assignment",async()=>{
    for(const damage of ["row","node","sealed","bucket","generation","extra_node","aggregate"]){
      const {model,codec,store}=await opened();await store.commitPage([{kind:"put",coin:coin(1)}],initial,codec);await store.close();
      if(damage==="row"){const row=[...model.tables.get("coins").rows.values()][0];row.amount="99";}
      if(damage==="node"){const nodes=model.tables.get("nodes").rows;nodes.delete(nodes.keys().next().value);}
      if(damage==="sealed"){const row=[...model.tables.get("meta").rows.values()][0];row.sealed[0]^=1;}
      if(damage==="generation"){const row=[...model.tables.get("meta").rows.values()][0];row.generation="0".repeat(32);}
      if(damage==="extra_node"){const row=[...model.tables.get("meta").rows.values()][0];model.tables.get("nodes").rows.set(JSON.stringify([SCOPE,row.generation,"invalid"]),{scope:SCOPE,generation:row.generation,id:"invalid",digest:"0".repeat(96)});}
      if(damage==="aggregate"){const row=[...model.tables.get("meta").rows.values()][0];const doc=codec.open(row.sealed);doc.totalAtoms="999";row.sealed=codec.seal(doc);}
      const next=await factory(SCOPE,model),checking=damage==="bucket"?{...codec,bucket:()=>"fffff"}:codec;
      await assert.rejects(next.recover(checking));await assert.rejects(next.page(),/incomplete/);await next.close();
    }
  });
  test("hot mutation validates only affected bucket/path; repeat refresh does not rescan all4097 rows",async()=>{
    const {model,codec,store}=await opened();for(let at=0;at<4097;at+=256)await store.commitPage(Array.from({length:Math.min(256,4097-at)},(_,i)=>({kind:"put",coin:coin(at+i)})),initial,codec);
    await store.close();const next=await factory(SCOPE,model);const checkpoint=await next.recover(codec);assert.equal(checkpoint.coinCount,4097);
    const before=model.reads.coins;await next.recover(codec);assert.equal(model.reads.coins,before);
    await next.commitPage([{kind:"remove",key:key(coin(2048)),address:coin(2048).address}],"{\"height\":100}",codec);
    assert.ok(model.reads.coins-before<64,"one update must not perform a global holdings walk");await next.close();
  });
  test("bucket streaming handles more than two pages in one secret-assigned bucket with bounded provider pages",async()=>{
    const model=persistentCoinBrowserModel(),codec={...coinCheckpointCodec(SCOPE),bucket:()=>"12345"},store=await factory(SCOPE,model);await store.reset(initial,codec);
    for(let at=0;at<513;at+=256)await store.commitPage(Array.from({length:Math.min(256,513-at)},(_,i)=>({kind:"put",coin:coin(at+i)})),initial,codec);
    await store.close();const next=await factory(SCOPE,model);assert.equal((await next.recover(codec)).coinCount,513);await next.close();
  });
  test("stable largest index retains u128 ties across restart and never truncates reserved-independent holdings",async()=>{
    const {model,codec,store}=await opened();const rows=[coin(3,7n),coin(2,7n),coin(1,(1n<<127n)-1n)];await store.commitPage(rows.map((coin)=>({kind:"put",coin})),initial,codec);await store.close();
    const next=await factory(SCOPE,model);await next.recover(codec);const found=[];
    /** @type {AmountCursor|undefined} */
    let after;
    do{
      /** @type {LargestPage} */
      const page=await next.largestPage({after,limit:1});
      found.push(...page.coins);after=page.nextAfter??undefined;
    }while(after);
    assert.deepEqual(found,[rows[2],rows[1],rows[0]]);await next.close();
  });
  test("reset reclaims only positively owned old generations and preserves another account",async()=>{
    const {model,codec,store}=await opened();await store.commitPage([{kind:"put",coin:coin(1)}],initial,codec);
    const otherScope=SCOPE+":other",otherCodec=coinCheckpointCodec(otherScope),other=await factory(otherScope,model);await other.reset(initial,otherCodec);await other.commitPage([{kind:"put",coin:coin(2)}],initial,otherCodec);
    const empty=await store.reset("{\"phase\":\"restart\"}",codec);assert.equal(empty.coinCount,0);assert.deepEqual(await other.get(key(coin(2))),coin(2));assert.equal((await store.page()).coins.length,0);await store.close();await other.close();
  });
  test("capacity failure and relaxed commit leave the prior checkpoint recoverable and never silently complete",async()=>{
    for(const mode of ["capacity","relaxed"]){
      const {model,codec,store}=await opened({maxCoins:1});const checkpoint=await store.commitPage([{kind:"put",coin:coin(1)}],initial,codec);if(mode==="relaxed")model.relaxWrites(true);
      await assert.rejects(store.commitPage([{kind:"put",coin:coin(2)}],"{\"ready\":true}",codec));await store.close();model.relaxWrites(false);
      const next=await factory(SCOPE,{...model,maxCoins:1});assert.deepEqual(await next.recover(codec),checkpoint);await next.close();
    }
  });
  test("scope and mutable aliases cannot cross accounts or rewrite an already snapshotted page",async()=>{
    const {model,codec,store}=await opened(),row=coin(1),expected={...row};const writing=store.commitPage([{kind:"put",coin:row}],initial,codec);row.amount=999n;const checkpoint=await writing;checkpoint.root="0".repeat(96);
    assert.deepEqual(await store.get(key(expected)),expected);await assert.rejects(store.commitPage([],initial,coinCheckpointCodec("another scope")),/scope/);await store.close();
    const next=await factory(SCOPE,model);assert.notEqual((await next.recover(codec)).root,checkpoint.root);await next.close();
  });
  test("an interrupted old-generation collection resumes the new sealed reset without reviving stale holdings",async()=>{
    const {model,codec,store}=await opened();
    await store.commitPage([{kind:"put",coin:coin(1)}],initial,codec);
    model.abortNthWrite(2);
    await assert.rejects(store.reset("{\"phase\":\"new-base\",\"ready\":false}",codec));
    await store.close();
    const next=await factory(SCOPE,model),checkpoint=await next.recover(codec);
    assert.equal(checkpoint.coinCount,0);assert.equal(checkpoint.progress,"{\"phase\":\"new-base\",\"ready\":false}");
    assert.equal(await next.get(key(coin(1))),null);
    assert.equal(model.tables.get("coins").rows.size,0);await next.close();
  });
  test("over-limit mutations and progress reject the complete operation before changing the durable checkpoint",async()=>{
    for(const oversized of ["rows","progress"]){
      const {model,codec,store}=await opened();const before=await store.recover(codec);
      const values=oversized==="rows"?Array.from({length:257},(_,i)=>({kind:"put",coin:coin(i)})):[];
      await assert.rejects(store.commitPage(values,oversized==="progress"?"x".repeat(4*1024*1024+1):initial,codec));await store.close();
      const next=await factory(SCOPE,model);assert.deepEqual(await next.recover(codec),before);await next.close();
    }
  });

}
