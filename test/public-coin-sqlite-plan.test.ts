import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "./support/sqlite.ts";
import test from "node:test";
import {sqlitePublicCoinStore} from "../src/wallet/public-coin-sqlite.ts";
import {publicCoinCursor} from "../src/wallet/public-coin-store.ts";
import type {PublicCoin,PublicCoinStore,PublicCoinSqlite,PublicCoinSqliteValue} from "../src/wallet/public-coin-store.ts";
function coin(index:number):PublicCoin{return {address:index%2?"t1alpha":"t1beta",transactionId:index.toString(16).padStart(96,"0"),outputIndex:0,amount:BigInt(index+1),height:1};}
test("deep global/address amount pages use the composite SQLite range",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"tenrai-coin-range-"));
  let store:PublicCoinStore|undefined;
  try{
    const database=new DatabaseSync(join(directory,"cache.sqlite"));
    let captured:{sql:string;values:PublicCoinSqliteValue[]}|undefined;
    const proxy:PublicCoinSqlite={exec:sql=>database.exec(sql),close:()=>database.close(),prepare:sql=>{
      const statement=database.prepare(sql);
      return {run:(...values)=>statement.run(...values),get:(...values)=>statement.get(...values),all:(...values)=>{
        if(sql.startsWith("SELECT coin_key,")&&sql.includes("ORDER BY inverse_amount"))captured={sql,values};
        return statement.all(...values);
      }};
    }};
    store=await sqlitePublicCoinStore(proxy,"range:test",{maxCoins:10000});
    for(let at=0;at<4097;at+=256)await store.putPage(Array.from({length:Math.min(256,4097-at)},(_,offset)=>coin(at+offset)));
    for(const address of [undefined,"t1alpha"]){
      captured=undefined;const cursor=coin(511);
      const page=await store.largestPage({after:{amount:cursor.amount,key:publicCoinCursor(cursor)},limit:37,...(address===undefined?{}:{address})});
      assert.equal(page.coins.length,37);assert.ok(page.coins.every(row=>row.amount<cursor.amount));assert.ok(captured);
      const query=captured as {sql:string;values:PublicCoinSqliteValue[]};
      const plan=database.prepare("EXPLAIN QUERY PLAN "+query.sql).all(...query.values).map(row=>String(row["detail"]));
      assert.ok(plan.some(row=>row.includes("SEARCH")&&row.includes("inverse_amount")),plan.join("\n"));
      assert.ok(plan.every(row=>!row.includes("SCAN tenrai_public_coin_cache")&&!row.includes("USE TEMP B-TREE")),plan.join("\n"));
    }
  }finally{try{await store?.close();}finally{await rm(directory,{recursive:true,force:true});}}
});
