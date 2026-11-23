import { required } from "./browser-model-types.mjs";
import assert from "node:assert/strict";
/** @param {any} test @param {any} functions @param {any} coin */
export function indexedPlanningCases(test,functions,coin){
  const {selectFromSource,includedFromSource,fillFromSource,firstFromSource}=functions;
  /** @param {number[]} amounts @param {Set<string>} [held] */
  function source(amounts,held=new Set()){
    const rows=amounts.map((amount,index)=>coin(index+1,BigInt(amount)));
    /** @type {number[]} */
    const lookups=[];
    const key=(/** @type {any} */row)=>row.transactionId?row.transactionId+":"+row.outputIndex:row.outpoint.transactionId+":"+row.outpoint.outputIndex;
    const available=()=>rows.filter(row=>!held.has(key(row)));
    return {rows,lookups,
      get:async(/** @type {string} */point)=>rows.find(row=>key(row)===point)??null,
      visit:async()=>{throw new Error("a managed indexed planner must not walk every coin");},
      largest:async(/** @type {number} */limit)=>{
        assert(limit<=16,"required-input filtering stays bounded");lookups.push(limit);
        return available().sort((a,b)=>a.amount===b.amount?key(a).localeCompare(key(b)):a.amount>b.amount?-1:1).slice(0,limit);
      },
      available:async()=>available().reduce((/** @type {bigint} */total,/** @type {any} */row)=>total+row.amount,0n),
    };
  }
  test("managed selection uses only indexed largest inputs and excludes exact retained holds",async()=>{
    const held=new Set(),s=source([20,12,9,8,7,6,5,4,3,2,1],held);
    const first=required(s.rows[0],"first indexed coin");held.add(first.transactionId?first.transactionId+":"+first.outputIndex:first.outpoint.transactionId+":"+first.outpoint.outputIndex);
    const picked=await selectFromSource(s,18n,2,new Set());
    assert.equal(picked.length,2);assert.equal(picked.reduce((/** @type {bigint} */n,/** @type {any} */row)=>n+row.amount,0n),21n);
    assert.deepEqual(s.lookups,[2]);assert(!picked.includes(first));
    assert.equal(await fillFromSource(s,picked,8,new Set(),{inline:1n,referenced:1n}),picked);
  });
  test("indexed coverage distinguishes an insufficient balance from a max-input deficit",async()=>{
    const s=source([7,6,5,4]);
    await assert.rejects(selectFromSource(s,20n,2,new Set()),(/** @type {any} */error)=>error.code==="compound-needed"&&error.details.available===22n);
    await assert.rejects(selectFromSource(s,23n,2,new Set()),(/** @type {any} */error)=>error.code==="insufficient"&&error.details.available===22n);
    assert.deepEqual(s.lookups,[2,2]);
  });
  test("required inputs remain exact and their value is not counted a second time",async()=>{
    const s=source([20,9,8,7]),include=[required(s.rows[0],"required indexed coin")];
    const picked=await includedFromSource(s,include,28n,2,new Set());
    assert.equal(picked.length,2);assert.equal(new Set(picked).size,2);assert(picked.includes(include[0]));
    assert.equal(picked.reduce((/** @type {bigint} */n,/** @type {any} */row)=>n+row.amount,0n),29n);assert.deepEqual(s.lookups,[2]);
  });
  test("sweep selection is an indexed bounded prefix",async()=>{
    const s=source([1,8,3,6,2]);const picked=await firstFromSource(s,3);
    assert.deepEqual(picked.map((/** @type {any} */row)=>row.amount),[8n,6n,3n]);assert.deepEqual(s.lookups,[3]);
  });
}
