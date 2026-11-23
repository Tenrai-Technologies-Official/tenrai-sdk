import { required } from "./browser-model-types.mjs";
/** @typedef {{address:string,height:number,kind:'received'|'spent',coin:import("../../src/wallet/public-coin-store.ts").PublicCoin}} ChainEvent */
import assert from "node:assert/strict";
/** @param {number|bigint} n */
const hash=n=>BigInt(n).toString(16).padStart(96,"0");
/** @param {any} row */
const point=row=>row.transactionId+row.outputIndex.toString(16).padStart(8,"0");
/** @param {any} value */
const clone=value=>structuredClone(value);
/** A controller scheduling model. Physical durability/AEAD are qualified by separate provider/WASM suites. */
/** @param {any} test @param {any} Inventory @param {any} reopen */
export function resumableCoinCases(test,Inventory,reopen){
  /** @param {any} [initial] */
  function disk(initial={}){
    /** @type {any} */
    const image={rows:new Map(),checkpoint:null,resets:0,...initial};
    return {image,open(){
      let closed=false;
      const live=()=>{if(closed)throw new Error("model closed");};
      /** @param {string} progress */
      const cp=progress=>({generation:"01".repeat(16),root:"02".repeat(48),progress,
        coinCount:image.rows.size,totalAtoms:/** @type {any[]} */([...image.rows.values()]).reduce((/** @type {bigint} */sum,/** @type {any} */row)=>sum+row.amount,0n).toString()});
      return {async recover(){live();return clone(image.checkpoint);},
        async reset(/** @type {string} */progress){live();image.rows.clear();image.resets++;image.checkpoint=cp(progress);return clone(image.checkpoint);},
        async commitPage(/** @type {any[]} */mutations,/** @type {string} */progress){
          live();assert(mutations.length<=256);/** @type {Map<string,any>} */const next=new Map(image.rows);
          for(const mutation of mutations){
            const key=mutation.kind==="put"?point(mutation.coin):mutation.key,old=next.get(key);
            if(mutation.kind==="put"){if(old)assert.deepEqual(old,mutation.coin);next.set(key,clone(mutation.coin));}
            else{if(old)assert.equal(old.address,mutation.address);next.delete(key);}
          }
          image.rows=next;image.checkpoint=cp(progress);return clone(image.checkpoint);
        },
        async get(/** @type {string} */key){live();return clone(image.rows.get(key)??null);},
        async page(/** @type {any} */query={}){
          live();const values=/** @type {any[]} */([...image.rows.values()]).filter(row=>(!query.address||row.address===query.address)&&(!query.after||point(row)>query.after))
            .sort((a,b)=>point(a).localeCompare(point(b)));
          const coins=values.slice(0,query.limit??256);return {coins:clone(coins),nextAfter:values.length>coins.length?point(coins.at(-1)):null};
        },
        async largestPage(/** @type {any} */query={}){
          live();const values=/** @type {any[]} */([...image.rows.values()]).filter(row=>(!query.address||row.address===query.address)&&(!query.after||row.amount<query.after.amount
              ||row.amount===query.after.amount&&point(row)>query.after.key))
            .sort((a,b)=>a.amount===b.amount?point(a).localeCompare(point(b)):a.amount>b.amount?-1:1);
          const coins=values.slice(0,query.limit??256);return {coins:clone(coins),nextAfter:values.length>coins.length?{amount:coins.at(-1).amount,key:point(coins.at(-1))}:null};
        },
        async close(){closed=true;},
      };
    }};
  }
  const codec={scope:"controller-fixture",open(){throw new Error("provider model owns fixture state");},seal(){throw new Error("provider model owns fixture state");},
    bucket(){return "00000";},hash(){return "00".repeat(48);}};
  const observed=(height=10)=>[{address:"a",branch:"receive",index:0,height,funded:true,used:true}];
  /** @param {number} n */
  const row=(n,height=9)=>({address:"a",transactionId:hash(n),outputIndex:0,amount:1n,height});
  /** @param {number} count @param {any} [options] */
  function chain(count,options={}){
    const initial=Array.from({length:count},(_,index)=>row(1_000_000+index));
    /** @type {ChainEvent[]} */
    const events=[];
    let height=10,calls=0,baseCalls=0,historyCalls=0,stop=0,poison="";
    /** @type {(string|null)[]} */
    const baseAfter=[];
    /** @type {(string|null)[]} */
    const historyCursors=[];
    /** @param {string} kind */
    const tick=kind=>{
      if(++calls>4000)throw new Error("moving head starvation");
      height=10+Math.floor(calls*3000/2500);
      if(options.rewards){
        //50 arrivals/sec at3s RTT, all lexically behind the large base cursor.
        for(let index=0;index<150;index++)events.push({address:"a",height,kind:"received",coin:row(calls*150+index,height)});
        if(calls===2)events.push({address:"a",height,kind:"spent",coin:row(1_000_000,height)});
      }
      if(stop&&calls>=stop)throw new Error("interrupted");
    };
    /** @param {number} target */
    const snapshot=target=>{
      const rows=new Map(initial.map(value=>[point(value),value]));
      for(const event of events)if(event.height<=target){
        if(event.kind==="received")rows.set(point(event.coin),event.coin);else rows.delete(point(event.coin));
      }
      return [...rows.values()].sort((a,b)=>point(a).localeCompare(point(b)));
    };
    const source={
      async base(/** @type {string} */address,/** @type {string|undefined} */after,/** @type {number} */limit){
        baseCalls++;baseAfter.push(after??null);tick("base");
        const values=snapshot(height).filter(value=>!after||point(value)>after),coins=values.slice(0,limit);
        return {address,anchor:{height,cutId:hash(height),stateRoot:hash(height+1000)},coins,more:values.length>coins.length};
      },
      async history(/** @type {any[]} */entries,/** @type {number} */target,/** @type {string|undefined} */cursor,/** @type {number} */limit){
        historyCalls++;historyCursors.push(cursor??null);tick("history");
        if(poison==="gap")throw new Error("history_not_held");
        const values=entries.flatMap((entry,index)=>events.filter(event=>event.address===entry.address&&event.height>entry.afterHeight&&event.height<=target)
          .map(event=>({...event,owner:index}))).sort((a,b)=>a.owner-b.owner||a.height-b.height
            ||(a.kind===b.kind?point(a.coin).localeCompare(point(b.coin)):a.kind==="received"?-1:1));
        const offset=cursor?Number.parseInt(cursor,16):0,take=Math.min(limit,options.historyLimit??limit);
        const selected=values.slice(offset,offset+take),end=offset+selected.length,remaining=values.slice(end);
        const completed=entries.filter((_,index)=>!remaining.some(event=>event.owner<=index)).map(entry=>entry.address);
        const page={atHeight:target,indexedHeight:height,historyFrom:0,events:selected.map(({owner,...event})=>event),
          completed,nextCursor:remaining.length?end.toString(16).padStart(224,"0"):null};
        if(poison==="height"&&page.events.length){const event=required(page.events[0],"poisoned history event");event.coin={...event.coin,height:target+1};}
        return page;
      },
    };
    return {source,snapshot,baseAfter,historyCursors,get height(){return height;},get calls(){return calls;},
      get baseCalls(){return baseCalls;},get historyCalls(){return historyCalls;},
      stopAt(/** @type {number} */value){stop=value;},poison(/** @type {string} */value){poison=value;}};
  }
  test("partial base pages survive close and resume strictly after the last durable point",async()=>{
    const backend=disk(),network=chain(6000);network.stopAt(5);
    await assert.rejects(Inventory.open(network.source,observed(),backend.open(),codec,()=>false,()=>{}),(/** @type {any} */error)=>error.cause?.message==="interrupted");
    const saved=JSON.parse(backend.image.checkpoint.progress),after=saved.base.after;
    assert(saved.base.pages>0);assert.equal(saved.mode,"scan");assert.equal(backend.image.rows.size,1024);
    const first=network.baseAfter.length;network.stopAt(0);
    const inventory=await Inventory.open(network.source,observed(network.height),backend.open(),codec,()=>false,()=>{});
    assert.equal(network.baseAfter[first],after);assert.equal(backend.image.resets,1);
    assert.equal(inventory.summaries()[0].outputs,6000);assert.equal(inventory.finalizedHeight,JSON.parse(backend.image.checkpoint.progress).height);
    await inventory.close();
  });
  test("a durable commit with lost caller ACK resumes its newer cursor without replaying a base prefix",async()=>{
    const backend=disk(),network=chain(3000),store=backend.open(),original=store.commitPage;let writes=0;
    store.commitPage=async(/** @type {any[]} */mutations,/** @type {string} */progress)=>{const value=await original(mutations,progress);if(++writes===4)throw new Error("lost ACK");return value;};
    await assert.rejects(Inventory.open(network.source,observed(),store,codec,()=>false,()=>{}),(/** @type {any} */error)=>error.cause?.message==="lost ACK");
    const saved=JSON.parse(backend.image.checkpoint.progress),first=network.baseAfter.length;
    const inventory=await Inventory.open(network.source,observed(network.height),backend.open(),codec,()=>false,()=>{});
    assert.equal(network.baseAfter[first],saved.base.after);assert.equal(inventory.summaries()[0].outputs,3000);await inventory.close();
  });
  test("WAN refresh catches arrivals behind the base cursor and spends without tip chasing",async()=>{
    const backend=disk(),network=chain(1800,{rewards:true}),held=new Set([hash(1_000_001)+":0"]);
    const inventory=await Inventory.open(network.source,observed(),backend.open(),codec,
      (/** @type {any} */coin)=>held.has(coin.transactionId+":"+coin.outputIndex),()=>{});
    const target=inventory.finalizedHeight,expected=network.snapshot(target);
    assert.equal(backend.image.rows.size,expected.length);assert.deepEqual([...backend.image.rows.keys()].sort(),expected.map(point).sort());
    assert(network.height>=target);assert(network.calls<80);
    assert(!(await inventory.largest(8)).some((/** @type {any} */coin)=>held.has(coin.transactionId+":"+coin.outputIndex)));
    const baseCalls=network.baseCalls;await inventory.refresh(observed(network.height));
    assert.equal(network.baseCalls,baseCalls,"hot refresh must use finite suffix history");await inventory.close();
  });
  test("an interrupted finite history page resumes its authenticated range cursor",async()=>{
    const backend=disk(),network=chain(18000,{rewards:true});network.stopAt(66);
    await assert.rejects(Inventory.open(network.source,observed(),backend.open(),codec,()=>false,()=>{}),(/** @type {any} */error)=>error.cause?.message==="interrupted");
    const saved=JSON.parse(backend.image.checkpoint.progress);assert(saved.range?.cursor);
    const cursor=saved.range.cursor,first=network.historyCursors.length;network.stopAt(0);
    const inventory=await Inventory.open(network.source,observed(network.height),backend.open(),codec,()=>false,()=>{});
    assert.equal(network.historyCursors[first],cursor);assert.equal(backend.image.resets,1);
    assert.deepEqual([...backend.image.rows.keys()].sort(),network.snapshot(inventory.finalizedHeight).map(point).sort());
    await inventory.close();
  });
  test("fixed batch maintenance completes10000 empty owners in at most157 WAN calls",async()=>{
    const backend=disk();let calls=0;
    const observations=Array.from({length:10000},(_,index)=>({address:"a"+index,branch:"receive",index,height:index===9999?20:10,funded:false,used:false}));
    const source={async base(){throw new Error("an empty observed owner needs no base");},
      async history(/** @type {any[]} */entries,/** @type {number} */target){
        calls++;return {atHeight:target,indexedHeight:20+calls*2,historyFrom:0,events:[],completed:entries.map((/** @type {any} */row)=>row.address),nextCursor:null};
      }};
    const inventory=await Inventory.open(source,observations,backend.open(),codec,()=>false,()=>{});
    assert.equal(inventory.finalizedHeight,20);assert.equal(inventory.addresses.length,10000);assert(calls<=157);await inventory.close();
  });
  test("expired range retry rebuilds only its advisory generation and preserves original holds",async()=>{
    const backend=disk(),network=chain(3000),held=new Set([hash(1_000_001)+":0"]);
    const heldBy=(/** @type {any} */coin)=>held.has(coin.transactionId+":"+coin.outputIndex);
    const previous=await Inventory.open(network.source,observed(),backend.open(),codec,heldBy,()=>{});
    const original=network.source.history;let missing=true;
    network.source.history=async(/** @type {any[]} */entries,/** @type {number} */target,/** @type {string|undefined} */cursor,/** @type {number} */limit)=>{if(missing){missing=false;throw Object.assign(new Error("expired range"),{status:404,reason:"history_not_held"});}return original(entries,target,cursor,limit);};
    const inventory=await reopen({previous,source:network.source,observed:observed(network.height+1),factory:async()=>backend.open(),codec,
      observe:async(/** @type {any[]} */tracked)=>tracked.map(row=>({...row,height:network.height,funded:true})),held:heldBy,restore:()=>{},budget:200065536,cancelled:()=>false});
    assert.equal(backend.image.resets,2);assert.equal(held.size,1);assert.equal(inventory.summaries()[0].outputs,3000);
    assert(!(await inventory.largest(8)).some(heldBy));await inventory.close();
  });
  test("explicit rebuild recovers a toxic safe-integer page anchor through an honest provider",async()=>{
    const backend=disk(),network=chain(900),high=Number.MAX_SAFE_INTEGER-100;
    const toxic={async base(/** @type {string} */address,/** @type {string|undefined} */after,/** @type {number} */limit){
        const page=await network.source.base(address,after,limit);
        return {...page,anchor:{height:high,cutId:hash(high),stateRoot:hash(high-1)}};
      },async history(/** @type {any[]} */entries,/** @type {number} */target){
        return {atHeight:target,indexedHeight:high,historyFrom:0,events:[],completed:entries.map(row=>row.address),nextCursor:null};
      }};
    const held=new Set([hash(1_000_001)+":0"]),isHeld=(/** @type {any} */coin)=>held.has(coin.transactionId+":"+coin.outputIndex);
    const previous=await Inventory.open(toxic,observed(),backend.open(),codec,isHeld,()=>{});
    assert.equal(previous.finalizedHeight,high);
    const restored=await reopen({rebuild:true,previous,source:network.source,observed:observed(network.height),codec,
      factory:async()=>backend.open(),observe:async(/** @type {any[]} */tracked)=>tracked.map(row=>({...row,height:network.height,funded:true})),
      held:isHeld,restore:(/** @type {any} */row)=>assert.equal(row.address,"a"),budget:200065536,cancelled:()=>false});
    assert(restored.finalizedHeight<high);assert.equal(restored.summaries()[0].outputs,900);assert.equal(backend.image.resets,2);
    assert.equal(held.size,1);assert(!(await restored.largest(8)).some(isHeld));
    await restored.close();
  });
  test("corrupt counters and missing intervals never publish a partial balance",async()=>{
    const backend=disk(),network=chain(3000);network.stopAt(4);
    await assert.rejects(Inventory.open(network.source,observed(),backend.open(),codec,()=>false,()=>{}));
    const checkpoint=backend.image.checkpoint,progress=JSON.parse(checkpoint.progress);progress.coins++;
    backend.image.checkpoint={...checkpoint,progress:JSON.stringify(progress)};
    const before=network.calls;await assert.rejects(Inventory.open(network.source,observed(),backend.open(),codec,()=>false,()=>{}),(/** @type {any} */error)=>/totals disagree/.test(error.cause?.message??""));
    assert.equal(network.calls,before);assert.equal(backend.image.resets,1);
    backend.image.checkpoint=checkpoint;network.stopAt(0);network.poison("gap");
    await assert.rejects(Inventory.open(network.source,observed(network.height),backend.open(),codec,()=>false,()=>{}),(/** @type {any} */error)=>/history_not_held/.test(error.cause?.message??""));
    assert.notEqual(JSON.parse(backend.image.checkpoint.progress).mode,"ready");
  });
}
