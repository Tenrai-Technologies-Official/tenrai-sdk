import assert from "node:assert/strict";
import test from "node:test";
import { PublicReservations } from "../src/wallet/public-reservations.ts";
const id=(n:number)=>n.toString(16).padStart(96,"0"),point=(n:number)=>id(n)+":0";

test("another artifact cannot overwrite or release an existing public reservation",()=>{
  const held=new PublicReservations(()=>false);held.claimOwned(id(1),[point(1)],100n);
  assert.throws(()=>held.claimOwned(id(2),[point(1)],200n),/another owner/);
  held.releaseOwned(id(2),[point(1)]);assert.equal(held.deadlines.get(point(1)),100n);
  held.claimOwned(id(1),[point(1)],100n);
  assert.throws(()=>held.claimOwned(id(1),[point(1)],101n),/immutable expiry/);
  held.releaseOwned(id(1),[point(1)]);assert.equal(held.deadlines.size,0);
});
test("whole-batch preflight refuses any duplicate or held input before installing any prefix",()=>{
  const held=new PublicReservations(()=>false);held.claimOwned(id(1),[point(1)],100n);
  assert.throws(()=>held.temporary([point(2),point(1)],200n),/holds a selected input/);
  assert.equal(held.deadlines.has(point(2)),false);
  assert.throws(()=>held.temporary([point(2),point(2)],200n),/repeat/);
  assert.equal(held.deadlines.size,1);
});
test("batch cleanup frees only unsent temporary claims and leaves signed/newer artifacts intact",()=>{
  const held=new PublicReservations(()=>false),batch=held.temporary([point(1),point(2)],100n);
  held.transfer(batch,id(1),[point(1)],100n);held.releaseOwned(batch,[point(1),point(2)]);
  assert.equal(held.deadlines.get(point(1)),100n);assert.equal(held.deadlines.has(point(2)),false);
  held.claimOwned(id(2),[point(2)],200n);held.releaseOwned(id(1),[point(2)]);
  assert.equal(held.deadlines.get(point(2)),200n);
});
test("recovery preflights the complete retained journal without publishing conflicting claims",()=>{
  const held=new PublicReservations(()=>false);
  assert.throws(()=>held.retainMany([{owner:id(1),keys:[point(1)],validUntil:100n},
    {owner:id(2),keys:[point(1)],validUntil:100n}]),/another owner/);
  assert.equal(held.deadlines.size,0);
  held.retainMany([{owner:id(1),keys:[point(1)],validUntil:100n},{owner:id(2),keys:[point(2)],validUntil:100n}]);
  assert.equal(held.deadlines.size,2);
});
test("private conflicts and changed batch ownership fail before any mutation",()=>{
  const privateHeld=new Set<string>(),held=new PublicReservations(key=>privateHeld.has(key));
  privateHeld.add(point(2));assert.throws(()=>held.temporary([point(1),point(2)],100n),/private artifact/);
  assert.equal(held.deadlines.size,0);privateHeld.clear();const batch=held.temporary([point(1)],100n);
  privateHeld.add(point(1));assert.throws(()=>held.transfer(batch,id(1),[point(1)],100n),/changed its artifact owner/);
  held.releaseOwned(id(1),[point(1)]);assert.equal(held.deadlines.size,1);
  held.releaseOwned(batch,[point(1)]);assert.equal(held.deadlines.size,0);
});
test("capacity refusal is finite and never installs a partial large claim",()=>{
  const held=new PublicReservations(()=>false);
  const points=Array.from({length:1024},(_,n)=>point(n));held.claimOwned(id(1),points,100n);
  assert.throws(()=>held.claimOwned(id(2),[point(1024)],100n),/Too many reserved/);
  assert.equal(held.deadlines.size,1024);assert.equal(held.deadlines.has(point(1024)),false);
  held.releaseOwned(id(2),points);assert.equal(held.deadlines.size,1024);
});
