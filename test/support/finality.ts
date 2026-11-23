// Scheduling double only. Genuine certificate/conflict verification is tested in Rust.
import {attachFinalityGuard} from "../../src/wallet/finality-guard.ts";
import type {Bindings} from "../../src/wallet/runtime.ts";
export function testFinality<T extends object>(root:T):T{
  Object.assign(root,{finalityScope:()=>"unit-finality",restoreFinalityState(){},finalityDirty:()=>false,
    finalityHalted:()=>false,finalityHeight:()=>0n,assertFinalitySafe(){},sealFinalityState:()=>new Uint8Array(40),acknowledgeFinalityState(){}});
  attachFinalityGuard(root as unknown as InstanceType<Bindings["WalletRoot"]>,{
    async run(_scope,work){return work(null,async()=>{});},close(){},
  });return root;
}
