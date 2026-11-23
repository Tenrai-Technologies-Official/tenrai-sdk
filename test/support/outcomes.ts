import type {OutcomeStore} from "../../src/wallet/outcome-store.ts";

/** Component fixture only; applications use a durable browser or disk SQLite provider. */
export function testOutcomes():OutcomeStore{
  const rows=new Map<string,Uint8Array>();
  return {
    async read(kind,id){return rows.get(kind+":"+id)?.slice()??null;},
    async write(kind,id,sealed){
      const key=kind+":"+id,previous=rows.get(key);
      if(previous){if(previous.length!==sealed.length||previous.some((byte,index)=>byte!==sealed[index]))throw new Error("immutable test outcome replaced");return;}
      if(rows.size>=256)throw new Error("test outcome fixture full");rows.set(key,sealed.slice());
    },
    async page(kind,after,limit=128){
      if(!Number.isSafeInteger(limit)||limit<1||limit>128)throw new Error("test outcome page bound");
      const ids=[...rows.keys()].filter(key=>key.startsWith(kind+":")).map(key=>key.slice(kind.length+1)).filter(id=>after===undefined||id>after).sort();
      return {ids:ids.slice(0,limit),next:ids.length>limit?ids[limit-1]!:null};
    },
  };
}
