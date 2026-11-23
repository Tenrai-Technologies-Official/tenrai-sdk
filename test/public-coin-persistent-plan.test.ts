import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "./support/sqlite.ts";
import test from "node:test";
import {sqlitePersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-sqlite.ts";
import {publicCoinInverseAmount} from "../src/wallet/public-coin-store.ts";
import type {FinalityGuardSqlite} from "../src/wallet/finality-guard-store.ts";
import type {PublicCoinCheckpointCodec} from "../src/wallet/public-coin-persistent-types.ts";
import {coinCheckpointCodec,coin,key} from "./support/public-coin-persistent-codec.mjs";

type Values=(string|number|null|Uint8Array)[];
type Query={sql:string;values:Values};
const SCOPE="fixture:persistent-query-plan",ROWS=65*256+1;
const PROGRESS='{"phase":"base","ready":false}';
function facts(index:number){return coin(index,BigInt(Math.floor(index/4)+1));}
function instrument(database:DatabaseSync,queries:Map<string,Query>):FinalityGuardSqlite{
  return {get isTransaction(){return database.isTransaction;},
    exec:sql=>database.exec(sql),close:()=>database.close(),prepare(sql){
      const statement=database.prepare(sql);
      return {get:(...values)=>statement.get(...values),run:(...values)=>statement.run(...values),
        all(...values){
          if(sql.includes("ORDER BY bucket,coin_key")&&values.length===4)queries.set("buckets",{sql,values});
          if(sql.includes("ORDER BY inverse_amount,coin_key")&&sql.includes("(inverse_amount,coin_key)>")){
            queries.set(sql.includes("AND address=?")?"address":"global",{sql,values});
          }
          return statement.all(...values);
        }};
    }};
}
function assertSeek(database:DatabaseSync,query:Query,columns:string):void{
  const plan=database.prepare("EXPLAIN QUERY PLAN "+query.sql).all(...query.values)
    .map(row=>String(row["detail"]));
  const compact=plan.map(row=>row.replaceAll(" ",""));
  assert.ok(compact.some(row=>row.includes("SEARCH")&&row.includes("("+columns+")>(?,?)")),plan.join("\n"));
  assert.ok(plan.every(row=>!row.includes("SCAN coin_persistent_rows_v1")&&!row.includes("USE TEMP B-TREE")),plan.join("\n"));
}

test("persistent recovery and equal-amount cursors seek composite indexes beyond64 pages",async()=>{
  const directory=await mkdtemp(join(tmpdir(),"tenrai-persistent-plan-")),file=join(directory,"coins.sqlite");
  const codec=coinCheckpointCodec(SCOPE) as PublicCoinCheckpointCodec;
  const queries=new Map<string,Query>();
  let owned:Awaited<ReturnType<typeof sqlitePersistentPublicCoinStore>>|undefined;
  let disk:DatabaseSync|undefined;
  try{
    owned=await sqlitePersistentPublicCoinStore(new DatabaseSync(file),SCOPE,{maxCoins:ROWS+1});
    await owned.recover(codec);
    await owned.reset(PROGRESS,codec);
    // Capture the product's real continuation SQL from an authenticated, incomplete fixture.
    await owned.commitPage(Array.from({length:256},(_,index)=>({kind:"put" as const,coin:facts(index)})),PROGRESS,codec);
    await owned.close();owned=undefined;
    owned=await sqlitePersistentPublicCoinStore(instrument(new DatabaseSync(file),queries),SCOPE,{maxCoins:ROWS+1});
    const checkpoint=(await owned.recover(codec))!;
    const cursor=facts(125);
    for(const address of [undefined,"t1alpha"]){
      await owned.largestPage({after:{amount:cursor.amount,key:key(cursor)},limit:31,
        ...(address===undefined?{}:{address})});
    }
    await owned.close();owned=undefined;
    assert.equal(queries.size,3);

    // The remaining raw rows are solely a physical query-plan fixture: no sealed root claims them.
    // Reopening this deliberately inconsistent cache must still fail its normal integrity check.
    disk=new DatabaseSync(file);
    const insert=disk.prepare("INSERT INTO coin_persistent_rows_v1(scope,generation,coin_key,bucket,address,inverse_amount,payload) VALUES(?,?,?,?,?,?,?)");
    disk.exec("BEGIN IMMEDIATE");
    for(let index=256;index<ROWS;index++){
      const value=facts(index),point=key(value),bucket=codec.bucket(point),inverseAmount=publicCoinInverseAmount(value.amount);
      const payload={...value,amount:value.amount.toString(),scope:SCOPE,generation:checkpoint.generation,
        key:point,bucket,inverseAmount};
      insert.run(SCOPE,checkpoint.generation,point,bucket,value.address,inverseAmount,JSON.stringify(payload));
    }
    disk.exec("COMMIT");
    assert.equal(disk.prepare("SELECT COUNT(*) AS count FROM coin_persistent_rows_v1").get()!["count"],ROWS);

    const deep=disk.prepare("SELECT bucket,coin_key FROM coin_persistent_rows_v1 ORDER BY bucket,coin_key LIMIT 1 OFFSET ?").get(64*256-1)!;
    const buckets=queries.get("buckets")!;
    const bucketQuery={sql:buckets.sql,values:[SCOPE,checkpoint.generation,deep["bucket"] as string,deep["coin_key"] as string]};
    assertSeek(disk,bucketQuery,"bucket,coin_key");
    const actual=disk.prepare(bucketQuery.sql).all(...bucketQuery.values);
    assert.equal(actual.length,256);
    for(let index=0;index<actual.length;index++){
      const previous=index?actual[index-1]!:deep,row=actual[index]!;
      assert.ok(String(row["bucket"])>String(previous["bucket"])
        ||row["bucket"]===previous["bucket"]&&String(row["coin_key"])>String(previous["coin_key"]));
    }

    for(const address of [undefined,"t1alpha"]){
      const captured=queries.get(address===undefined?"global":"address")!;
      const query={sql:captured.sql,values:[SCOPE,checkpoint.generation,
        ...(address===undefined?[]:[address]),publicCoinInverseAmount(cursor.amount),key(cursor),32]};
      assertSeek(disk,query,"inverse_amount,coin_key");
      const actual:string[]=disk.prepare(query.sql).all(...query.values).map(row=>String(row["coin_key"]));
      const expected=Array.from({length:ROWS},(_,index)=>facts(index))
        .filter(row=>(address===undefined||row.address===address)
          &&(row.amount<cursor.amount||row.amount===cursor.amount&&key(row)>key(cursor)))
        .sort((left,right)=>left.amount===right.amount?(key(left)<key(right)?-1:key(left)>key(right)?1:0)
          :left.amount>right.amount?-1:1)
        .slice(0,32).map(key);
      assert.deepEqual(actual,expected);
      assert.equal(actual[0],key(facts(126+(address===undefined?0:1))),"equal amounts retain key-ascending order");
    }
    disk.close();disk=undefined;
    owned=await sqlitePersistentPublicCoinStore(new DatabaseSync(file),SCOPE,{maxCoins:ROWS+1});
    await assert.rejects(owned.recover(codec),/integrity|hash|corrupt/);
  }finally{
    disk?.close();
    try{await owned?.close();}finally{await rm(directory,{recursive:true,force:true});}
  }
});
