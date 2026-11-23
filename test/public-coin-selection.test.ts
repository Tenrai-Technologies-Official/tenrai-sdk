import assert from "node:assert/strict";
import test from "node:test";
import { selectCoins,fillCoins,type Coin } from "../src/wallet/plan.ts";
import { selectFromSource,fillFromSource } from "../src/wallet/public-coin-selection.ts";
import type { CoinSource } from "../src/wallet/public-coin-source.ts";
import { PublicCoinInventory } from "../src/wallet/public-coin-source.ts";
import { testPublicCoins } from "./support/public-inventory.ts";
const point=(coin:Coin)=>coin.transactionId+":"+coin.outputIndex;
function generated(count:number,owners:number):CoinSource{
  return {async get(){return null;},async visit(take){
    for(let index=0;index<count;index+=1){
      const coin={address:"owner"+(index%owners),transactionId:index.toString(16).padStart(96,"0"),outputIndex:0,
        amount:10000n+BigInt(index*37%100000),height:1};
      if(take(coin)===false)return;
    }
  }};
}
test("streamed selection and dust fill match the independent slice planner",async()=>{
  const source=generated(1000,17),all:Coin[]=[];await source.visit(coin=>{all.push(coin);});
  const known=new Set(["owner0","owner3"]),points=(rows:Coin[])=>rows.map(point).sort();
  for(const limit of [1,2,4,8])for(const target of [1n,10000n,80000n,140000n,500000n,1000000n,100000000n]){
    let expected:Coin[];
    try{expected=selectCoins(all,target,limit,known);}
    catch(error){await assert.rejects(selectFromSource(source,target,limit,known),{code:(error as {code:string}).code});continue;}
    const actual=await selectFromSource(source,target,limit,known);assert.deepEqual(points(actual),points(expected));
    for(const fees of [{inline:1n,referenced:1n},{inline:50000n,referenced:30000n}]){
      assert.deepEqual(points(await fillFromSource(source,actual,limit,known,fees)),points(fillCoins(expected,all,limit,known,fees)));
    }
  }
});
test("one million generated rows have no owned global coin vector",async()=>{
  const source=generated(1000000,512),selected=await selectFromSource(source,700000n,8,new Set());
  assert.ok(selected.length<=8);assert.ok(selected.reduce((sum,coin)=>sum+coin.amount,0n)>=700000n);
});
test("duplicate order and arithmetic poison reject the source",async()=>{
  const bad:CoinSource={async get(){return null;},async visit(take){
    const row={address:"owner",transactionId:"a".repeat(96),outputIndex:0,amount:(1n<<128n)-1n};
    take(row);take({...row,transactionId:"b".repeat(96),amount:1n});
  }};
  await assert.rejects(selectFromSource(bad,1n,8,new Set()),/overflow/);
});
test("inventory close callers share the actual outstanding durability acknowledgement",async()=>{
  const store=await testPublicCoins();let finish!:()=>void;
  const closed=new Promise<void>(resolve=>{finish=resolve;});store.close=()=>closed;
  const inventory=new PublicCoinInventory(store,()=>false),first=inventory.close(),second=inventory.close();
  let done=false;void second.then(()=>{done=true;});await Promise.resolve();assert.equal(done,false);
  assert.equal(first,second);finish();await second;
});
