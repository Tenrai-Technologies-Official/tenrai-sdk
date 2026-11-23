import { deferred, modelIdbFactory, modelLockManager, ModelKeyRange, required } from "./browser-model-types.mjs";
/** Test-only multi-store transaction/commit/lease model; it is not a browser crash simulator. */
export function persistentCoinBrowserModel(){
  /** @type {Map<string,any>} */ const tables=new Map();
/** @type {Map<string,boolean>} */ const held=new Map();
  /** @type {any[]} */ const queue=[];
/** @type {{coins:number,nodes:number,meta:number}&Record<string,number>} */ const reads={coins:0,nodes:0,meta:0};
let active=false,abortNext=false,loseNext=false,relaxed=false,abortAt=0;
  /** @type {any} */ let hold;
  /** @param {any} value */ const copy=(value)=>value===undefined?undefined:structuredClone(value);
  /** @param {any} a @param {any} b @returns {number} */
  function compare(a,b){if(Array.isArray(a)&&Array.isArray(b)){for(let i=0;i<Math.min(a.length,b.length);i++){const result=compare(a[i],b[i]);
if(result)return result;
}return a.length-b.length;
}if(Array.isArray(a))return 1;
if(Array.isArray(b))return -1;
return a<b?-1:a>b?1:0;
}
  /** @param {any} key @param {any} range */
  function contains(key,range){if(!range)return true;
const a=compare(key,range.lower),b=compare(key,range.upper);
return(a>0||a===0&&!range.lowerOpen)&&(b<0||b===0&&!range.upperOpen);
}
  /** @param {any} row @param {any} path */
  function key(row,path){return Array.isArray(path)?path.map((/** @type {any} */ name)=>row[name]):row[path];
}
  function start(){if(!active&&queue.length){active=true;
queue.shift()();
}}
  function open(/** @type {string} */ name,/** @type {number} */ version=1){
    if(name!=="tenrai-public-coins-persistent-v1"||version!==1)throw new Error("Unexpected persistent coin schema.");
    /** @type {any} */ const request={};
let closed=false;
    const fresh=tables.size===0;
    /** @type {any} */ const database={
      objectStoreNames:{contains:(/** @type {string} */ name)=>tables.has(name)},
      createObjectStore(/** @type {string} */ name,/** @type {any} */ options){const table={path:options.keyPath,indexes:new Map(),rows:new Map()};
tables.set(name,table);
return {createIndex(/** @type {string} */ name,/** @type {any} */ path){table.indexes.set(name,path);
}};
},
      close(){closed=true;
},
      transaction(/** @type {any} */ names,/** @type {string} */ mode,/** @type {any} */ options){
        if(closed)throw new Error("Closed persistent coin DB.");
        const allowed=new Set(Array.isArray(names)?names:[names]),write=mode==="readwrite";
        if([...allowed].some((name)=>!tables.has(name)))throw new Error("Unknown persistent coin table.");
        if(write&&options?.durability!=="strict")throw new Error("Missing strict coin transaction.");
        /** @type {Map<string,Map<string,any>>} */ let working=new Map();
        /** @type {any[]} */ const waiting=[];
        let entered=false,finished=false,pending=0,epoch=0;
        /** @type {any} */ const tx={durability:relaxed?"relaxed":"strict",error:null};
        function next(){active=false;
queueMicrotask(start);
}
        function abort(){if(finished)return;
finished=true;
tx.error??=new Error("Persistent coin transaction aborted.");
queueMicrotask(()=>{tx.onabort?.();if(entered)next();});
}
        function commit(){
          if(finished)return;
if(write&&(abortNext||abortAt===1)){abortNext=false;abortAt=0;abort();return;}
if(write&&abortAt>1)abortAt--;
finished=true;
          if(write)for(const [name,rows]of working)tables.get(name).rows=new Map([...rows].map(([key,value])=>[key,copy(value)]));
          if(write&&loseNext){loseNext=false;
tx.error=new Error("Physical commit acknowledgement lost.");
tx.onabort?.();
}else tx.oncomplete?.();
next();
        }
        function idle(){if(!entered||finished||pending)return;
const observed=++epoch;
queueMicrotask(()=>{if(finished||pending||observed!==epoch)return;if(write&&hold){const saved=hold;hold=undefined;saved.commit=commit;saved.abort=abort;saved.entered();}else commit();});
}
        /** @param {() => any} work */
        function operation(work){
          /** @type {any} */ const op={};
pending++;
epoch++;
          const run=()=>queueMicrotask(()=>{if(!finished){try{op.result=copy(work());op.onsuccess?.();}catch(error){tx.error=error;op.error=error;op.onerror?.();abort();}}pending--;idle();});
          if(entered)run();
else waiting.push(run);
return op;
        }
        /** @param {string} name @param {string} [index] @returns {any} */
        function source(name,index){
          const table=tables.get(name),path=index===undefined?table.path:table.indexes.get(index);
          if(!path)throw new Error("Unknown coin index.");
          const rowMap=()=>required(working.get(name),"entered transaction table");
          return {
            get(/** @type {any} */ value){return operation(()=>{reads[name]=(reads[name]??0)+1;return rowMap().get(JSON.stringify(value));});
},
            put(/** @type {any} */ value){const row=copy(value);
return operation(()=>{if(!write)throw new Error("Write in readonly TX.");rowMap().set(JSON.stringify(key(row,table.path)),row);return key(row,table.path);});
},
            delete(/** @type {any} */ value){return operation(()=>rowMap().delete(JSON.stringify(value)));
},
            count(/** @type {any} */ range){return operation(()=>[...rowMap().values()].filter((row)=>contains(key(row,path),range)).length);
},
            index(/** @type {string} */ other){return source(name,other);
},
            openCursor(/** @type {any} */ range){
              /** @type {any[]} */ let entries;
let at=0;
/** @type {any} */ const op={};
              /** @param {any} [target] */
              function advance(target){
                const started=operation(()=>{
                  entries??=[...rowMap()].map(([primary,row])=>({primary,row,key:key(row,path)})).filter((entry)=>contains(entry.key,range)).sort((a,b)=>compare(a.key,b.key));
                  let entry;while(at<entries.length){const found=entries[at++];if(rowMap().has(found.primary)&&(target===undefined||compare(found.key,target)>=0)){entry=found;break;}}
                  if(!entry)return null;reads[name]=(reads[name]??0)+1;return entry;
                });
                started.onerror=()=>{op.error=started.error;
op.onerror?.();
};
                started.onsuccess=()=>{const entry=started.result;
op.result=entry?{key:entry.key,primaryKey:JSON.parse(entry.primary),value:copy(entry.row),continue:advance,delete:()=>operation(()=>rowMap().delete(entry.primary))}:null;
op.onsuccess?.();
};
              }
              advance();
return op;
            },
          };
        }
        tx.abort=abort;
tx.objectStore=(/** @type {string} */ name)=>{if(!allowed.has(name))throw new Error("Table outside TX.");
return source(name);
};
        queue.push(()=>{if(finished){next();return;}entered=true;working=new Map([...allowed].map((name)=>[name,new Map([...tables.get(name).rows].map(([key,value])=>[key,copy(value)]))]));for(const run of waiting)run();idle();});
queueMicrotask(start);
return tx;
      },
    };
    request.result=database;
queueMicrotask(()=>{if(fresh)request.onupgradeneeded?.();request.onsuccess?.();});
return request;
  }
  const indexedDb=modelIdbFactory(open,compare);
  const lockManager=modelLockManager(held);
  const keyRange=ModelKeyRange;
  return {tables,held,reads,indexedDb,lockManager,keyRange,
    abortNextWrite(){abortNext=true;
},abortNthWrite(/** @type {number} */ n){abortAt=n;},loseNextCommit(){loseNext=true;
},relaxWrites(/** @type {boolean} */ value){relaxed=value;
},
    holdNextWrite(){
const ready=deferred();
const control={entered:ready.resolve,started:ready.promise,
/** @returns {void} */commit(){throw new Error("Fixture write has not reached strict commit");},
/** @returns {void} */abort(){throw new Error("Fixture write has not reached its abort boundary");}};
hold=control;return control;
},
  };
}
