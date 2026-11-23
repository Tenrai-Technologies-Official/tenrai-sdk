import type {Bindings} from "./runtime.ts";
import type {Network} from "../types/common.ts";
import type {PublicCoinCheckpoint,PublicCoinCheckpointCodec} from "./public-coin-persistent-types.ts";
export interface OwnedPublicCoinCodec extends PublicCoinCheckpointCodec{readonly chainId:string;close():void}
export function publicCoinCodec(wasm:Bindings,root:InstanceType<Bindings["WalletRoot"]>,network:Network,genesis:string|undefined,account:number):OwnedPublicCoinCodec{
  const native=new wasm.PublicCoinCache(root,network,genesis,account);let closed=false;
  const assert=()=>{if(closed)throw new Error("The public checkpoint codec closed.");};
  return {scope:native.scope,chainId:native.chainId,
    bucket(key){assert();return native.bucket(key);},hash(domain,bytes){assert();return native.hash(domain,bytes);},
    open(sealed){assert();return JSON.parse(native.open(sealed)) as PublicCoinCheckpoint;},
    seal(checkpoint){assert();return native.seal(JSON.stringify(checkpoint));},
    close(){if(!closed){closed=true;native.free();}}};
}
