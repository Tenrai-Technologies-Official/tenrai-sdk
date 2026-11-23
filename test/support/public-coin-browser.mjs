import { deferred, modelIdbFactory, modelLockManager, ModelKeyRange } from "./browser-model-types.mjs";
/** Test-only IndexedDB request/transaction/lock model; it does not simulate browser power loss. */
export function coinCacheBrowserModel() {
  /** @type {Map<string, any>} */ const rows = new Map();
  /** @type {string[]} */ const events = [];
  /** @type {Map<string, boolean>} */ const held = new Map();
  let created = false, relaxed = false, abortNext = false;
  /** @type {null | {started: Promise<void>, noticed: () => void, commit: () => void, abort: () => void}} */ let hold = null;
  /** @param {any} a @param {any} b @returns {number} */
  function compare(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i=0; i<Math.min(a.length,b.length); i++) { const order = compare(a[i],b[i]); if (order) return order; }
      return a.length-b.length;
    }
    if (Array.isArray(a)) return 1;
    if (Array.isArray(b)) return -1;
    return a<b ? -1 : a>b ? 1 : 0;
  }
  const keyRange = ModelKeyRange;
  /** @param {any} key @param {any} range */
  function contains(key, range) { const lo=compare(key,range.lower),hi=compare(key,range.upper);return (lo>0||lo===0&&!range.lowerOpen)&&(hi<0||hi===0&&!range.upperOpen); }
  /** @param {any} value */ const copy = (value) => value===undefined ? undefined : structuredClone(value);
  /** @param {string} _name @param {number} [_version] */
  function open(_name,_version = 1) {
    /** @type {any} */ const request = {};
    let closed = false;
    /** @type {any} */ const database = {
      objectStoreNames: {contains: (/** @type {string} */ name) => created&&name==="coins"},
      createObjectStore() { created=true;return {createIndex() {}}; },
      close() { closed=true;events.push("close"); },
      transaction(/** @type {string} */ table, /** @type {string} */ mode, /** @type {any} */ options) {
        if (closed || table!=="coins" || !created) throw new Error("invalid test database state");
        if (mode==="readwrite" && options?.durability!=="strict") throw new Error("missing strict cache write");
        const writing=mode==="readwrite";
        const working=new Map([...rows].map(([key,value])=>[key,copy(value)]));
        let pending=0,finished=false,epoch=0;
        /** @type {any} */ const tx = {error:null,durability:relaxed?"relaxed":"strict"};
        function abort() {
          if(finished)return;finished=true;tx.error=new Error("cache transaction aborted");events.push("abort");queueMicrotask(()=>tx.onabort?.());
        }
        function commit() {
          if(finished)return;
          if(abortNext&&writing){abortNext=false;abort();return;}
          finished=true;
          if(writing){rows.clear();for(const[key,value]of working)rows.set(key,copy(value));}
          events.push("commit");tx.oncomplete?.();
        }
        function idle() {
          if(pending||finished)return;
          const at=++epoch;
          queueMicrotask(()=>{
            if(pending||finished||at!==epoch)return;
            if(writing&&hold){const waiting=hold;hold=null;waiting.commit=commit;waiting.abort=abort;events.push("held");waiting.noticed();}
            else commit();
          });
        }
        /** @param {() => void} work */
        function schedule(work) {
          pending+=1;epoch+=1;queueMicrotask(()=>{
            if(!finished){try{work();}catch(error){tx.error=error;abort();}}
            pending-=1;idle();
          });
        }
        /** @param {() => any} work */
        function operation(work) {
          /** @type {any} */ const op={transaction:tx};
          schedule(()=>{op.result=copy(work());events.push("request-success");op.onsuccess?.();});return op;
        }
        /** @param {string} [index] */
        function source(index) {
          return {
            get(/** @type {any} */ key){return operation(()=>working.get(JSON.stringify(key)));},
            put(/** @type {any} */ value){return operation(()=>{working.set(JSON.stringify([value.scope,value.generation,value.key]),copy(value));return value.key;});},
            delete(/** @type {any} */ key){return operation(()=>working.delete(JSON.stringify(key)));},
            index(/** @type {string} */ name){return source(name);},
            openCursor(/** @type {any} */ range) {
              const keys=[...working].map(([primary,value])=>{
                const prefix=[value.scope,value.generation];
                const key=index==="address_key"?[...prefix,value.address,value.key]
                  :index==="amount_key"?[...prefix,value.inverseAmount,value.key]
                  :index==="address_amount"?[...prefix,value.address,value.inverseAmount,value.key]:[...prefix,value.key];
                return {primary,value,key};
              }).filter((entry)=>contains(entry.key,range)).sort((a,b)=>compare(a.key,b.key));
              let at=0;
              /** @type {any} */ const op={transaction:tx};
              const next=()=>schedule(()=>{
                const entry=keys[at++];
                op.result=entry?{value:copy(entry.value),key:entry.key,primaryKey:JSON.parse(entry.primary),
                  delete:()=>operation(()=>working.delete(entry.primary)),continue:next}:null;
                events.push("cursor");op.onsuccess?.();
              });
              next();return op;
            },
          };
        }
        tx.abort=abort;tx.objectStore=()=>source();queueMicrotask(idle);return tx;
      },
    };
    request.result=database;
    queueMicrotask(()=>{if(!created)request.onupgradeneeded?.();request.onsuccess?.();});return request;
  }
  const indexedDb=modelIdbFactory(open,compare);
  const lockManager=modelLockManager(held);
  return {rows,events,held,indexedDb,keyRange,lockManager,
    relaxWrites(/** @type {boolean} */ value){relaxed=value;},
    abortNextWrite(){abortNext=true;},
    holdNextWrite(){
      const ready=deferred();
      const control={started:ready.promise,noticed:ready.resolve,
        /** @returns {void} */commit(){throw new Error("Fixture write has not reached strict commit");},
        /** @returns {void} */abort(){throw new Error("Fixture write has not reached its abort boundary");}};
      hold=control;return control;
    },
  };
}
