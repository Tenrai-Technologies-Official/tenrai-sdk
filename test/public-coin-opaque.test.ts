import test from "node:test";
import {DatabaseSync} from "./support/sqlite.ts";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {protocolBindings} from "../src/wallet/runtime.ts";
import {publicCoinCodec} from "../src/wallet/public-coin-codec.ts";
import {sqlitePersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-sqlite.ts";
import {indexedDbPersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-indexeddb.ts";
import {persistentCoinBrowserModel} from "./support/public-coin-persistent-browser.mjs";
import {opaqueCoinProviderCases} from "./support/public-coin-opaque-cases.mjs";
import type {PersistentPublicCoinStore} from "../src/wallet/public-coin-persistent-types.ts";

async function context(){
  const wasm=await protocolBindings(),entropy=new Uint8Array(32).fill(61),root=new wasm.WalletRoot(entropy,"");
  entropy.fill(0);
  const codec=publicCoinCodec(wasm,root,"development",undefined,0),other=publicCoinCodec(wasm,root,"development",undefined,1);
  return {codec,other,close(){other.close();codec.close();root.free();}};
}
type Factory=(scope:string)=>Promise<PersistentPublicCoinStore>;
opaqueCoinProviderCases(test,context,async(work:(factory:Factory)=>Promise<void>)=>{
  const directory=await mkdtemp(join(process.env["TENRAI_TEST_CWD"]??tmpdir(),"tenrai-opaque-public-"));
  try{await work(scope=>sqlitePersistentPublicCoinStore(new DatabaseSync(join(directory,"coins.sqlite")),scope,{maxCoins:10000}));}
  finally{await rm(directory,{recursive:true,force:true});}
});
opaqueCoinProviderCases(test,context,async(work:(factory:Factory)=>Promise<void>)=>{
  const model=persistentCoinBrowserModel();
  await work(scope=>indexedDbPersistentPublicCoinStore(scope,model));
});
