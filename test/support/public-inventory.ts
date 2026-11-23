import type { PublicCoin,PublicCoinStore,PublicCoinQuery,PublicLargestCoinQuery } from "../../src/wallet/public-coin-store.ts";
import { publicCoinCursor } from "../../src/wallet/public-coin-store.ts";
/** Small deterministic fixture store only; production uses IndexedDB or dedicated SQLite. */
export async function testPublicCoins():Promise<PublicCoinStore>{
  const rows=new Map<string,PublicCoin>();let closed=false;
  const check=()=>{if(closed)throw new Error("fixture cache closed");};
  const page=(query:PublicCoinQuery={})=>{
    check();const selected=[...rows.values()].filter(row=>(query.address===undefined||row.address===query.address)
      &&(query.after===undefined||publicCoinCursor(row)>query.after)).sort((a,b)=>publicCoinCursor(a).localeCompare(publicCoinCursor(b)));
    const coins=selected.slice(0,query.limit??256);return {coins,nextAfter:selected.length>coins.length?publicCoinCursor(coins.at(-1)!):null};
  };
  return {
    async clearAddress(address){check();for(const [key,row]of rows)if(row.address===address)rows.delete(key);},
    async putPage(values){check();for(const row of values){const key=publicCoinCursor(row),old=rows.get(key);
      if(old&&(old.address!==row.address||old.amount!==row.amount||old.height!==row.height))throw new Error("immutable fixture row changed");
      rows.set(key,{...row});}},
    async removePage(keys){check();for(const key of keys)rows.delete(key);},
    async get(key){check();return rows.get(key)??null;},async page(query){return page(query);},
    async largestPage(query:PublicLargestCoinQuery={}){
      check();const selected=[...rows.values()].filter(row=>(query.address===undefined||row.address===query.address)
        &&(query.after===undefined||row.amount<query.after.amount||row.amount===query.after.amount&&publicCoinCursor(row)>query.after.key))
        .sort((a,b)=>a.amount>b.amount?-1:a.amount<b.amount?1:publicCoinCursor(a).localeCompare(publicCoinCursor(b)));
      const coins=selected.slice(0,query.limit??256),last=coins.at(-1);
      return {coins,nextAfter:selected.length>coins.length&&last?{amount:last.amount,key:publicCoinCursor(last)}:null};
    },async close(){closed=true;rows.clear();},
  };
}
