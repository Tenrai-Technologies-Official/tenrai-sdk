import {createHash,createHmac,timingSafeEqual} from "node:crypto";

/** Fixture codec tests provider persistence. Genuine CC/WASM sealing is tested separately. */
/** @param {string} scope @param {string} [secret] */
export function coinCheckpointCodec(scope,secret="fixture-local-coin-codec"){
  /** @param {any} document */
  function body(document){return Buffer.from(JSON.stringify({scope,document}));
}
  /** @param {Uint8Array} bytes */
  function mac(bytes){return createHmac("sha384",secret).update("coin-cache-fixture\0").update(bytes).digest();
}
  return {scope,
    hash(/** @type {any} */ domain,/** @type {Uint8Array} */ bytes){return createHash("sha384").update(domain).update("\0").update(bytes).digest("hex");
},
    bucket(/** @type {string} */ key){return createHmac("sha384",secret).update(scope).update("\0bucket\0").update(key).digest("hex").slice(0,5);
},
    seal(/** @type {any} */ doc){const bytes=body(doc);
return new Uint8Array(Buffer.concat([mac(bytes),bytes]));
},
    open(/** @type {Uint8Array} */ sealed){
      const bytes=Buffer.from(sealed);
if(bytes.length<48||!timingSafeEqual(bytes.subarray(0,48),mac(bytes.subarray(48))))throw new Error("Wrong checkpoint purpose/authentication.");
      const value=JSON.parse(bytes.subarray(48).toString("utf8"));
if(value.scope!==scope)throw new Error("Wrong checkpoint scope.");
return value.document;
    },
  };
}
/** @param {number} index @param {bigint} [amount] @param {string} [address] */
export function coin(index,amount=BigInt(index+1),address=index%2?"t1alpha":"t1beta"){
  return {address,transactionId:index.toString(16).padStart(96,"0"),outputIndex:index%7,amount,height:index};
}
/** @param {any} row */
export function key(row){return row.transactionId+row.outputIndex.toString(16).padStart(8,"0");
}
