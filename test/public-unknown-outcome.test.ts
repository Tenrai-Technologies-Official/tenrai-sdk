import { testFinality } from "./support/finality.ts";
import { submitPublic, resendPublic } from "../src/wallet/wallet-public.ts";
import assert from "node:assert/strict";
import {test} from "node:test";
import {PublicSendEvidence} from "../src/wallet/public-send-evidence.ts";
import type {PublicWalletState} from "../src/wallet/wallet-public.ts";
import type {Bindings} from "../src/wallet/runtime.ts";
import type {TenraiClient} from "../src/client.ts";
import type {OpenTransfer} from "../src/wallet/wallet.ts";

const id=(byte:number)=>byte.toString(16).padStart(96,"0");
const chain=id(7),digest=id(8),input=id(9)+":0";
function gate(){let resolve!:()=>void;const promise=new Promise<void>((done)=>{resolve=done;});return {resolve,promise};}
/** These oracles isolate journal scheduling; genuine QC/Patricia verification belongs to Rust/WASM. */
function fixture(){
  let height=101;let freed=0;let invalid=false;let absent=true;let foreign=false;let failArchive=false;let failSave=false;let proofWait:Promise<void>|undefined;let beforeAnswer=()=>{};
  const manifest=JSON.stringify({network:"development",chain_id:chain,transaction_limits:{max_wire_bytes:47104}});
  const entry:OpenTransfer={transactionId:digest,wireHex:"f077",manifest,validUntil:100n,sentAt:0,spends:[{key:input,address:"dtrai1test"}],needsReview:true};
  const open=new Map([[digest,entry]]);const claims=new Map([[input,digest]]);const archived=new Map<string,{entry:OpenTransfer;height:number}>();
  const events:string[]=[];let restoreFailed=false;
  class Scan{
    startHeadOnly(){}next(){return '{"kind":"done"}';}
    registrationVerifiedHead(){return JSON.stringify({network:"development",chain_id:chain,finalized:{height,cut_id:id(1),state_root:id(2),validator_set_id:id(3)}});}
    free(){freed++;}
  }
  const wasm={PrivateScan:Scan,validateManifest:(text:string)=>text,inspectTransaction:()=>JSON.stringify({transaction_id:digest,body:{transaction_id:digest,chain_id:chain,valid_until_height:"100",inputs:[{transaction_id:id(9),output_index:0}]}}),
    verifyFinalizedUtxoPresence:()=>{events.push("verified");if(invalid)throw new Error("invalid exact presence proof");}} as unknown as Bindings;
  const journal={chainId:chain,async retainUnknown(value:OpenTransfer,anchor:{height:number}){events.push("archive");archived.set(value.transactionId,{entry:value,height:anchor.height});if(failArchive)throw new Error("archive write outcome uncertain");}};
  const state={wasm,network:"development",open,assertOpen(){if(restoreFailed)throw new Error("restore required");},session:()=>undefined,journal:()=>journal,coinHeight:()=>undefined,
    async save(){events.push("active");if(failSave)throw new Error("active write outcome uncertain");},releaseOwned(owner:string,keys:readonly string[]){events.push("release");for(const key of keys)if(claims.get(key)===owner)claims.delete(key);},failRestore(){restoreFailed=true;}} as unknown as PublicWalletState;
  const client={proofs:{async utxoPresence(){events.push("presence");if(proofWait)await proofWait;beforeAnswer();return {network:"development",chain_id:foreign?id(99):chain,proofs:[{record:absent?null:"00".repeat(118)}]};}}} as unknown as TenraiClient;
  const root=testFinality({}) as InstanceType<Bindings["WalletRoot"]>;
  const evidence=new PublicSendEvidence(state,{wasm,network:"development",account:0,root:()=>root,genesis:()=>undefined});
  return {entry,open,claims,archived,events,evidence,client,freed:()=>freed,restoreFailed:()=>restoreFailed,
    height:(value:number)=>{height=value;},invalid:()=>{invalid=true;},unused:()=>{absent=false;},foreign:()=>{foreign=true;},archiveFailure:()=>{failArchive=true;},saveFailure:()=>{failSave=true;},waitProof:(wait:Promise<void>)=>{proofWait=wait;},beforeAnswer:(work:()=>void)=>{beforeAnswer=work;}};
}

test("public head-only source coverage durably preserves UNKNOWN before owner-specific active release",async()=>{
  const c=fixture();assert.deepEqual(await c.evidence.reconcile(c.client),[digest]);
  assert.equal(c.archived.get(digest)?.entry.wireHex,"f077");assert.equal(c.archived.get(digest)?.height,101);
  assert.equal(c.open.size,0);assert.equal(c.claims.size,0);assert.deepEqual(c.events,["presence","verified","archive","active","release"]);
  await c.evidence.close();assert.equal(c.freed(),1);
});
test("all inputs proven present expire unused, while equality, invalid proofs and unrelated chains retain holds",async()=>{
  const unused=fixture();unused.unused();await unused.evidence.reconcile(unused.client);assert.equal(unused.archived.size,0);assert.equal(unused.open.size,0);
  const equal=fixture();equal.height(100);await equal.evidence.reconcile(equal.client);assert.equal(equal.open.size,1);assert.equal(equal.events.length,0);
  for(const fail of [(c:ReturnType<typeof fixture>)=>c.invalid(),(c:ReturnType<typeof fixture>)=>c.foreign()]){
    const c=fixture();fail(c);await assert.rejects(c.evidence.reconcile(c.client));assert.equal(c.open.size,1);assert.equal(c.claims.size,1);assert.equal(c.archived.size,0);
  }
});
test("uncertain archive or active commits preserve the original active artifact and fail spending closed",async()=>{
  for(const fail of [(c:ReturnType<typeof fixture>)=>c.archiveFailure(),(c:ReturnType<typeof fixture>)=>c.saveFailure()]){
    const c=fixture();fail(c);await assert.rejects(c.evidence.reconcile(c.client));
    assert.equal(c.archived.size,1);assert.equal(c.open.get(digest),c.entry);assert.equal(c.claims.get(input),digest);assert.equal(c.restoreFailed(),true);assert.ok(!c.events.includes("release"));
  }
});
test("a replaced original or changed verified head cannot close another reservation",async()=>{
  const changed=fixture();changed.beforeAnswer(()=>changed.height(102));await assert.rejects(changed.evidence.reconcile(changed.client));assert.equal(changed.claims.size,1);assert.equal(changed.archived.size,0);
  const replaced=fixture();replaced.beforeAnswer(()=>replaced.open.set(digest,{...replaced.entry}));await assert.rejects(replaced.evidence.reconcile(replaced.client));assert.equal(replaced.claims.size,1);assert.equal(replaced.archived.size,0);
});
test("closing while a physical proof read is pending drains it before freeing the finality context",async()=>{
  const c=fixture(),proof=gate();c.waitProof(proof.promise);
  const running=c.evidence.reconcile(c.client);while(!c.events.includes("presence"))await new Promise<void>(resolve=>setImmediate(resolve));
  let closed=false;const closing=c.evidence.close().then(()=>{closed=true;});await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(closed,false);assert.equal(c.freed(),0);proof.resolve();await assert.rejects(running);await closing;
  assert.equal(c.freed(),1);assert.equal(c.open.size,1);assert.equal(c.archived.size,0);assert.equal(c.claims.size,1);
});


test("managed public submission requires its durable journal before decoding, claims or POST", async () => {
  let claims = 0, requests = 0;
  const state = { assertOpen() {}, journal: () => undefined, open: new Map([[digest, {}]]),
    claimOwned() { claims++; } } as unknown as PublicWalletState;
  const client = { node: { info: async () => { requests++; throw new Error("unexpected network"); } },
    transactions: { submit: async () => { requests++; throw new Error("unexpected POST"); } } } as unknown as TenraiClient;
  await assert.rejects(submitPublic(state, client, {} as OpenTransfer), /durable public journal/);
  await assert.rejects(resendPublic(state, client), /durable public journal/);
  assert.equal(claims, 0);
  assert.equal(requests, 0);
});
