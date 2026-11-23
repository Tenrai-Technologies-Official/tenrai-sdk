import { deferred, required } from "./browser-model-types.mjs";
/** @typedef {import("../../src/wallet/public-coin-store.ts").PublicCoinPage} CoinPage */
/** @typedef {import("../../src/wallet/public-coin-store.ts").PublicLargestCoinPage} LargestPage */
/** @typedef {import("../../src/wallet/public-coin-store.ts").PublicAmountCursor} AmountCursor */
import { coinCacheBrowserModel } from "./public-coin-browser.mjs";

/** @param {number} index @param {bigint} [amount] @param {string} [address] */
export function coin(index, amount=BigInt(index+1), address=index%2?"t1alpha":"t1beta") {
  return {address,transactionId:index.toString(16).padStart(96,"0"),outputIndex:index%7,amount,height:index};
}
/** @param {any} value */
export function key(value) {return value.transactionId+value.outputIndex.toString(16).padStart(8,"0");}
/** @param {any} test @param {any} assert @param {any} factory @param {any} Operations */
export function publicCoinProviderCases(test,assert,factory,Operations) {
  /** @param {any} [options] */
  async function opened(options={}) {const model=coinCacheBrowserModel();return {model,store:await factory("chain:account",{...model,...options})};}
  test("public cache pages every outpoint and exact global largest amount with u128 ties",async()=>{
    const {model,store}=await opened();/** @type {any[]} */ const rows=Array.from({length:1025},(_,i)=>coin(i,BigInt(i%43+1)*10n**30n));
    required(rows[511],"maximum-valued coin").amount=(1n<<128n)-1n;
    for(let i=0;i<rows.length;i+=256)await store.putPage(rows.slice(i,i+256));
    const found=[];
    /** @type {string|undefined} */
    let after;
    do{
      /** @type {CoinPage} */
      const page=await store.page({after,limit:37});assert.ok(page.coins.length<=37);
      found.push(...page.coins);after=page.nextAfter??undefined;
    }while(after);
    assert.deepEqual(found.map(key),rows.map(key).sort());
    const ordered=[];
    /** @type {AmountCursor|undefined} */
    let cursor;
    do{
      /** @type {LargestPage} */
      const page=await store.largestPage({after:cursor,limit:31});
      ordered.push(...page.coins);cursor=page.nextAfter??undefined;
    }while(cursor);
    const expected=[...rows].sort((a,b)=>a.amount>b.amount?-1:a.amount<b.amount?1:key(a)<key(b)?-1:1);
    assert.deepEqual(ordered.map(key),expected.map(key));assert.equal(required(ordered[0],"largest coin").amount,(1n<<128n)-1n);
    const held=[];
    /** @type {AmountCursor|undefined} */
    let addressCursor;
    do{
      /** @type {LargestPage} */
      const page=await store.largestPage({address:"t1alpha",after:addressCursor,limit:19});
      held.push(...page.coins);addressCursor=page.nextAfter??undefined;
    }while(addressCursor);
    assert.deepEqual(held.map(key),expected.filter((row)=>row.address==="t1alpha").map(key));
    await store.close();assert.equal(model.rows.size,0);assert.equal(model.held.size,0);
  });
  test("public cache acknowledges strict commit before close can release its physical lease",async()=>{
    const {model,store}=await opened();const control=model.holdNextWrite();
    let done=false;const writing=store.putPage([coin(1)]).then(()=>{done=true;});
    await control.started;assert.equal(done,false);assert.equal(model.rows.size,0);
    const closing=store.close();assert.equal(model.held.size,1);
    await assert.rejects(factory("chain:account",model),/already in use/);
    control.commit();await writing;await closing;assert.equal(done,true);assert.equal(model.held.size,0);
  });
  test("public cache abort latches incomplete and a new generation rebuilds without stale rows",async()=>{
    const {model,store}=await opened();await store.putPage([coin(1)]);model.abortNextWrite();
    await assert.rejects(store.putPage([coin(2)]));assert.equal(model.rows.size,1);
    await assert.rejects(store.page(),/incomplete/);await assert.rejects(store.get(key(coin(1))),/incomplete/);
    await store.close();const next=await factory("chain:account",model);assert.equal(await next.get(key(coin(1))),null);await next.close();
  });
  test("public cache cannot silently replace an immutable outpoint under another address or amount",async()=>{
    const {model,store}=await opened();const first=coin(1);await store.putPage([first]);await store.putPage([first]);
    await assert.rejects(store.putPage([{...first,amount:first.amount+1n}]));
    await assert.rejects(store.page(),/incomplete/);assert.equal(model.rows.size,1);await store.close();
  });
  test("public cache cap refuses the whole overflowing page and preserves existing records until close",async()=>{
    const {model,store}=await opened({maxCoins:3});await store.putPage([coin(1),coin(2)]);
    await assert.rejects(store.putPage([coin(3),coin(4)]),/budget/);assert.equal(model.rows.size,2);
    await assert.rejects(store.page(),/incomplete/);await store.close();
    const next=await factory("chain:account",{...model,maxCoins:3});await next.putPage([coin(1),coin(2),coin(3)]);
    await next.removePage([key(coin(1)),key(coin(1+100))]);await next.putPage([coin(4)]);assert.equal((await next.page()).coins.length,3);
    await next.clearAddress("t1alpha");await next.putPage([coin(5)]);await next.close();
  });
  test("public cache removal and address clear touch only their exact current generation",async()=>{
    const {model,store}=await opened();const other=await factory("other:account",model);
    await store.putPage([coin(0),coin(1),coin(2),coin(3)]);await other.putPage([coin(0)]);
    await store.removePage([key(coin(2))]);await store.clearAddress("t1alpha");
    assert.deepEqual((await store.page()).coins.map(key),[key(coin(0))]);
    assert.equal((await other.page()).coins.length,1);await store.close();assert.equal(model.rows.size,1);await other.close();
  });
  test("public cache snapshots caller objects and does not expose mutable storage aliases",async()=>{
    const {store}=await opened();const original=coin(2),expected={...original};const writing=store.putPage([original]);original.amount=999n;await writing;
    const returned=await store.get(key(expected));assert.deepEqual(returned,expected);returned.amount=111n;
    assert.deepEqual(await store.get(key(expected)),expected);await store.close();
  });
  test("public cache cursor has no colon and ties order by canonical outpoint ascending",async()=>{
    const {store}=await opened();const rows=[coin(100,10n),coin(3,10n),coin(19,11n)];await store.putPage(rows);
    const first=await store.largestPage({limit:1});assert.equal(first.coins[0].amount,11n);assert.equal(first.nextAfter.key.length,104);assert.ok(!first.nextAfter.key.includes(":"));
    const second=await store.largestPage({after:first.nextAfter,limit:1});assert.equal(key(second.coins[0]),key(coin(3)));
    const last=await store.largestPage({after:second.nextAfter,limit:1});assert.equal(key(last.coins[0]),key(coin(100)));assert.equal(last.nextAfter,null);await store.close();
  });
  test("public cache damaged local indexes latch rather than publish a fabricated balance",async()=>{
    const {model,store}=await opened();await store.putPage([coin(1)]);const saved=[...model.rows.values()][0];saved.inverseAmount="0".repeat(32);
    await assert.rejects(store.get(key(coin(1))));await assert.rejects(store.page(),/incomplete/);await store.close();
  });
  test("public cache rejects unsupported relaxed transaction acknowledgement",async()=>{
    const {model,store}=await opened();model.relaxWrites(true);await assert.rejects(store.putPage([coin(1)]));
    assert.equal(model.rows.size,0);model.relaxWrites(false);await assert.rejects(store.page(),/incomplete/);await store.close();
  });
  for(const [label,bad]of [
    ["u128 overflow",{...coin(1),amount:1n<<128n}],["zero",{...coin(1),amount:0n}],
    ["unsafe height",{...coin(1),height:Number.MAX_SAFE_INTEGER+1}],["u32 overflow",{...coin(1),outputIndex:0x1_0000_0000}],
  ])test("public cache rejects "+label+" and cannot mark the generation complete",async()=>{
    const {store}=await opened();await assert.rejects(store.putPage([bad]));await assert.rejects(store.page(),/incomplete/);await store.close();
  });
  test("public cache keeps request batches bounded and rejects duplicate outpoints",async()=>{
    const {store}=await opened();await assert.rejects(store.putPage(Array.from({length:257},(_,i)=>coin(i))));await store.close();
    const next=await opened();await assert.rejects(next.store.putPage([coin(1),coin(1)]));await next.store.close();
  });
  test("public cache operation owner drains started work before cleanup and bounds pending requests",async()=>{
    const blocked=deferred(),started=deferred();let clean=false;
    const owner=new Operations(async()=>{clean=true;});const writes=[owner.run(()=>{started.resolve();return blocked.promise;})];
    await started.promise;for(let i=1;i<8;i++)writes.push(owner.run(()=>blocked.promise));
    const all=Promise.allSettled(writes);await assert.rejects(owner.run(async()=>{}),/queue is full/);
    const closing=owner.close();assert.equal(clean,false);blocked.resolve();await all;await closing;assert.equal(clean,true);
  });
}
