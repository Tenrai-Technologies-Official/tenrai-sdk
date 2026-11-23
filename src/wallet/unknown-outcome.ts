import {outcomeBytes,outcomeIdentity,type OutcomeDomain,type OutcomeStore} from "./outcome-store.ts";

export interface OutcomeAnchor {
  height:number;
  cut_id:string;
  state_root:string;
  validator_set_id:string;
}
export interface UnknownOutcome<T> {
  format:1;
  outcome:"unknown";
  domain:OutcomeDomain;
  digest:string;
  /** The current certified coverage, never the transaction's execution height. */
  closedAt:OutcomeAnchor;
  entry:T;
}
interface ExpiringArtifact {validUntil:number|string|bigint;}
function closedAfter(anchor:OutcomeAnchor,entry:ExpiringArtifact):void{
  const value=entry.validUntil;
  if(typeof value!=="bigint"&&(typeof value!=="string"||! /^(0|[1-9][0-9]{0,19})$/.test(value))&&(typeof value!=="number"||!Number.isSafeInteger(value)||value<0))throw new TypeError("invalid original signed expiry");
  const until=BigInt(value);if(until<0n||until>0xffff_ffff_ffff_ffffn||BigInt(anchor.height)<=until)throw new TypeError("the retained outcome predates canonical signed expiry");
}
export interface OutcomeCodec {
  seal(id:string,plain:Uint8Array):Uint8Array|Promise<Uint8Array>;
  open(id:string,sealed:Uint8Array):Uint8Array|Promise<Uint8Array>;
}
export class UnknownOutcomeError extends Error {
  readonly outcome="unknown";
  readonly digest:string;
  readonly closedAtHeight:number;
  constructor(digest:string,closedAtHeight:number){
    super("The original payment outcome is unknown. Do not create a replacement payment automatically.");
    this.name="UnknownOutcomeError";this.digest=digest;this.closedAtHeight=closedAtHeight;
  }
}
export function outcomeAnchor(value:unknown):OutcomeAnchor{
  if(!value||typeof value!=="object"||Array.isArray(value))throw new TypeError("Invalid outcome coverage anchor.");
  const row=value as Record<string,unknown>;
  if(typeof row.height!=="number"||!Number.isSafeInteger(row.height)||row.height<0)throw new TypeError("Invalid outcome coverage height.");
  const hash=(value:unknown)=>{if(typeof value!=="string"||!/^[0-9a-f]{96}$/.test(value))throw new TypeError("Invalid outcome coverage commitment.");return value;};
  return {height:row.height,cut_id:hash(row.cut_id),state_root:hash(row.state_root),validator_set_id:hash(row.validator_set_id)};
}

/** Only the caller's verified coverage can authorize closing an active monetary hold. */
export class OutcomeArchive {
  readonly store:OutcomeStore;
  readonly codec:OutcomeCodec;
  constructor(store:OutcomeStore,codec:OutcomeCodec){this.store=store;this.codec=codec;}
  async read<T extends ExpiringArtifact>(domain:OutcomeDomain,digest:string,validate:(entry:unknown)=>T):Promise<UnknownOutcome<T>|null>{
    outcomeIdentity(domain,digest);
    const sealed=await this.store.read(domain,digest);
    if(sealed===null)return null;
    const plain=await this.codec.open(this.#id(domain,digest),outcomeBytes(sealed));
    try{
      if(!(plain instanceof Uint8Array)||plain.byteLength>5*1024*1024-40)throw new Error("The outcome record exceeds its bound.");
      const row:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain));
      if(!row||typeof row!=="object"||Array.isArray(row))throw new Error("Invalid retained outcome.");
      const item=row as Record<string,unknown>;
      if(item.format!==1||item.outcome!=="unknown"||item.domain!==domain||item.digest!==digest)throw new Error("A retained outcome changed its identity.");
      const closedAt=outcomeAnchor(item.closedAt),entry=validate(item.entry);closedAfter(closedAt,entry);
      return {format:1,outcome:"unknown",domain,digest,closedAt,entry};
    }finally{if(plain instanceof Uint8Array)plain.fill(0);}
  }
  async retain<T extends ExpiringArtifact>(domain:OutcomeDomain,digest:string,closedAt:OutcomeAnchor,entry:T,validate:(value:unknown)=>T,same:(left:T,right:T)=>boolean):Promise<UnknownOutcome<T>>{
    outcomeIdentity(domain,digest);closedAt=outcomeAnchor(closedAt);
    const previous=await this.read(domain,digest,validate);
    if(previous){if(!same(previous.entry,entry))throw new Error("The original ambiguous payment artifact cannot be replaced.");return previous;}
    const checked=validate(entry);closedAfter(closedAt,checked);
    const receipt:UnknownOutcome<T>={format:1,outcome:"unknown",domain,digest,closedAt,entry:checked};
    const plain=new TextEncoder().encode(JSON.stringify(receipt,(_key,value:unknown)=>typeof value==="bigint"?value.toString():value));
    try{
      if(plain.byteLength>5*1024*1024-40)throw new Error("The retained outcome exceeds its bound.");
      const sealed=outcomeBytes(await this.codec.seal(this.#id(domain,digest),plain));
      await this.store.write(domain,digest,sealed);
      return receipt;
    }finally{plain.fill(0);}
  }
  #id(domain:OutcomeDomain,digest:string):string{return "unknown-"+domain+"-"+digest;}
}
