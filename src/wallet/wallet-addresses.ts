import {checkedCoinTotal} from "./public-coin-source.ts";
import {ResumableCoinInventory,type CoinObservation} from "./public-coin-resume.ts";
import {publicCoinScanSource,freshPublicCoinObservations} from "./public-coin-scan-source.ts";
import {publicCoinCodec,type OwnedPublicCoinCodec} from "./public-coin-codec.ts";
import {reopenPublicCoins} from "./public-coin-reopen.ts";
import type {Bindings} from "./runtime.ts";
import {indexedDbPersistentPublicCoinStore} from "./public-coin-persistent-indexeddb.ts";
import { type PublicCoinView } from "./public-coin-source.ts";
import type { WalletOptions } from "./types.ts";
import { type AddressProofDocument, type AddressProofRequest, readAddressProofRequest } from "../address.ts";
import type { TenraiClient } from "../client.ts";
import { TenraiWalletError } from "../errors.ts";
import type { Network } from "../types/common.ts";
import type { StakePositionView } from "../types/staking.ts";
import * as funds from "./funds.ts";
import { RECENT_PAYMENT_CUTS } from "./context.ts";
import { DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX, type KeyChain } from "./keychain.ts";
import type { MultisigSession } from "./multisig.ts";
import type { NativeLockSession, NativeLockSpendReview, SignedNativeLockSpend } from "./native-locks.ts";
import type { Coin } from "./plan.ts";
import type { ActivityOptions, Branch, WalletActivity, WalletBalance, WalletOutput } from "./types.ts";

function usedIndex(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < -1 || value > 0x7fff_ffff) {
    throw new TenraiWalletError("used indices must be whole numbers from -1 to 2147483647", "invalid");
  }
  return value;
}

type CoinRead = { found: funds.Scan; view: PublicCoinView; reused: boolean };

/** Account address discovery and signatures share the wallet's keychain. */
export class WalletAddresses {
  #used: Record<Branch, number> | undefined;
  #issued = 0;
  #closed=false;
  #coinTail:Promise<void>=Promise.resolve();
  readonly #coinWorking=new Set<Promise<unknown>>();
  #coinRelease:(()=>void)|undefined;
  #coinInventory:ResumableCoinInventory|undefined;
  #coinCodec:OwnedPublicCoinCodec|undefined;
  #coinChain:string|undefined;
  #coinHeight: number | undefined;
  #coinScan: { client: TenraiClient; scan: funds.Scan; receive: number; change: number } | undefined;
  readonly #keys: KeyChain;
  readonly coinOptions:Pick<WalletOptions,"publicCoinStore"|"publicCoinMaxCoins"|"publicCoinEventLimit">;
  readonly wasm:Bindings|undefined;
  readonly genesis:()=>string|undefined;
  readonly heldKeys:()=>ReadonlySet<string>;
  readonly #held: (coin: Coin) => boolean;
  readonly network: Network;
  readonly account: number;
  constructor(keys: KeyChain, network: Network, account: number, held: (coin: Coin) => boolean, coinOptions:Pick<WalletOptions,"publicCoinStore"|"publicCoinMaxCoins"|"publicCoinEventLimit">={},wasm?:Bindings,genesis:()=>string|undefined=()=>undefined,heldKeys:()=>ReadonlySet<string>=()=>new Set()) {
    this.heldKeys=heldKeys;this.coinOptions=coinOptions;this.wasm=wasm;this.genesis=genesis;
    this.#keys = keys;
    this.#held = held;
    this.network = network;
    this.account = account;
  }
  get coinHeight(): number | undefined { return this.#coinHeight; }
  get fingerprint(): string {
    return this.#keys.root().fingerprint();
  }

  /** The highest used index of each branch found so far, to keep with the wallet; undefined before the first scan. */
  get usedAddresses(): Readonly<Record<Branch, number>> | undefined {
    return this.#used === undefined ? undefined : { ...this.#used };
  }

  /** Hands back what an earlier session found, so the next scan looks 20 past it instead of 100 from the start. */
  rememberUsed(used: Record<Branch, number>): void {
    const checked = { receive: usedIndex(used?.receive), change: usedIndex(used?.change) };
    this.#used = {
      receive: Math.max(this.#used?.receive ?? -1, checked.receive),
      change: Math.max(this.#used?.change ?? -1, checked.change),
    };
  }

  /**
   * Hands out the receiving address after every used and handed-out one, so no earlier call returned it;
   * scans keep looking 20 past it. Needs a scan or `rememberUsed` first.
   */
  newAddress(): { index: number; address: string } {
    if (this.#used === undefined) {
      throw new TenraiWalletError("scan the wallet first, with balance, activity or rescan", "invalid");
    }
    const index = this.floor("receive") + 1;
    const address = this.address(index);
    this.#issued = index;
    return { index, address };
  }

  /** The receiving index `newAddress` handed out last, 0 (the main address) before; keep it with the wallet. */
  get lastIssued(): number {
    return this.#issued;
  }

  /** Hands back `lastIssued` from an earlier session, so scans keep covering the addresses handed out. */
  rememberIssued(index: number): void {
    if (!Number.isSafeInteger(index) || index < 0 || index > 0x7fff_ffff) {
      throw new TenraiWalletError("the issued index must be a whole number from 0 to 2147483647", "invalid");
    }
    this.#issued = Math.max(this.#issued, index);
  }

  /**
   * Checks `depth` addresses (1000 by default, at most 10000) past the last used one on both branches,
   * for coins sent to addresses far beyond it, such as by another wallet holding the same phrase.
   * Returns the highest used index of each branch.
   */
  async rescan(client: TenraiClient, options: { depth?: number;rebuildCoinCache?:boolean } = {}): Promise<Readonly<Record<Branch, number>>> {
    const depth = options.depth ?? funds.RESCAN_DEPTH;
    if (!Number.isSafeInteger(depth) || depth < 1 || depth > funds.MAX_RESCAN_DEPTH) {
      throw new TenraiWalletError(`depth must be a whole number from 1 to ${funds.MAX_RESCAN_DEPTH}`, "invalid");
    }
    const found=await this.scan(client, depth);
    if(options.rebuildCoinCache===true){const inventory=await this.openCoins(client,found,true);await inventory.close();}
    return { ...(this.#used ?? { receive: -1, change: -1 }) };
  }

  async scan(client: TenraiClient, gap?: number): Promise<funds.Scan> {
    const found = await funds.scan(client, (index, branch) => this.address(index, branch), {
      known: { receive: this.floor("receive"), change: this.floor("change") },
      gap: gap ?? (this.#used === undefined ? funds.RESTORE_GAP_LIMIT : funds.GAP_LIMIT),
    });
    this.#used = {
      receive: Math.max(this.#used?.receive ?? -1, found.used.receive),
      change: Math.max(this.#used?.change ?? -1, found.used.change),
    };
    return found;
  }

  /** Receiving address number `index`; 0 is the wallet's first address. */
  address(index = 0, branch: Branch = "receive"): string {
    return this.#keys.key(branch, index).address;
  }

  /** Public key for one derived address, suitable for a threshold descriptor. */
  multisigMemberPublicKey(index = 0, branch: Branch = "receive"): Uint8Array {
    return new Uint8Array(this.#keys.key(branch, index).publicKey);
  }

  /** Public ML-DSA key at a reserved change index for validator registration or rotation. */
  validatorConsensusPublicKey(index = DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX): Uint8Array {
    return new Uint8Array(this.#keys.validatorSigner(index, "validator").publicKey);
  }

  /** Adds this wallet's signatures after the caller reviewed the exact package template. */
  signMultisigPackage(
    session: MultisigSession,
    packageBytes: Uint8Array,
    reviewedTemplate: string,
    index = 0,
    branch: Branch = "receive",
  ): Uint8Array {
    if (session.network !== this.network) {
      throw new TenraiWalletError("the multisig package is for another network", "wrong-network");
    }
    const member = this.#keys.key(branch, index);
    return session.signMember(packageBytes, reviewedTemplate, member.publicKey, (message) =>
      this.#keys.root().sign(String(this.account), branch, String(index), message, "spend"),
    );
  }

  /** Signs the exact native lock spend the caller has reviewed. No private key leaves the WASM. */
  async signNativeLockSpend(session: NativeLockSession, review: NativeLockSpendReview, index = 0, branch: Branch = "receive"): Promise<SignedNativeLockSpend> {
    if (session.network !== this.network) throw new TenraiWalletError("the native lock is for another network", "wrong-network");
    const key = this.#keys.key(branch, index);
    return session.signSpend(review, key.publicKey, (message) => this.#keys.root().sign(String(this.account), branch, String(index), message, "spend"));
  }

  /** Whether the address is one of this wallet's that a scan, `address` or `newAddress` derived. */
  owns(address: string): boolean {
    return this.#keys.path(address) !== undefined;
  }

  /** Branch and index of one of this wallet's addresses, as for `owns`; undefined for any other. */
  pathOf(address: string): Readonly<{ branch: Branch; index: number }> | undefined {
    const path = this.#keys.path(address);
    return path && { branch: path.branch, index: path.index };
  }

  /**
   * Scans receive and change addresses and sums their finalized balances. The first scan checks 100
   * addresses past the last used one, later ones 20 past the highest used address found so far.
   */
  async balance(client: TenraiClient): Promise<WalletBalance> {
    const found=await this.scan(client),inventory=await this.openCoins(client,found);
    try{
      const summaries=this.#coinInventory!.summaries();let atoms=0n,outputs=0;
      for(const row of summaries){atoms=checkedCoinTotal(atoms,row.atoms);outputs+=row.outputs;
        if(!Number.isSafeInteger(outputs))throw new TenraiWalletError("Public output count overflow.","rejected");}
      const totals=new Map(summaries.map(row=>[row.address,{atoms:row.atoms,outputs:row.outputs}]));
      return {atoms,outputs,indexedHeight:inventory.finalizedHeight,
        addresses:[...totals].map(([address,total])=>{
          const path=this.#keys.path(address);if(!path)throw new TenraiWalletError("A public holding has no owned derivation path.","rejected");
          return {address,branch:path.branch,index:path.index,atoms:total.atoms,outputs:total.outputs};
        })};
    }finally{await inventory.close();}
  }

  openCoins(client:TenraiClient,found?:funds.Scan,rebuild=false):Promise<PublicCoinView>{
    return this.#trackCoins(this.#openCoins(client,found,rebuild)).then((read) => read.view);
  }
  paymentCoins(client: TenraiClient, anchor: { chain: string; height: number }): Promise<CoinRead> {
    return this.#trackCoins(this.#openCoins(client, undefined, false, anchor));
  }
  async #trackCoins<T>(work:Promise<T>):Promise<T>{
    this.#coinWorking.add(work);
    try{return await work;}finally{this.#coinWorking.delete(work);}
  }
  async #openCoins(client:TenraiClient,found?:funds.Scan,rebuild=false,anchor?: { chain: string; height: number }):Promise<CoinRead>{
    if(this.#closed)throw new TenraiWalletError("The wallet is closed.","rejected");
    const previous=this.#coinTail;let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});this.#coinTail=previous.then(()=>gate);
    await previous;
    if(this.#closed){release();throw new TenraiWalletError("The wallet is closed.","rejected");}
    let active=true;
    const stop=()=>{if(active){active=false;this.#coinRelease=undefined;release();}};
    this.#coinRelease=stop;
    const assert=()=>{if(!active||this.#closed)throw new TenraiWalletError("The public coin selection lease closed.","rejected");};
    try{
      const prior = this.#coinScan;
      const inventory = this.#coinInventory;
      if (anchor && prior?.client === client && inventory && this.#coinChain === anchor.chain &&
          prior.receive === this.floor("receive") && prior.change === this.floor("change") &&
          anchor.height >= inventory.finalizedHeight && anchor.height - inventory.finalizedHeight <= RECENT_PAYMENT_CUTS) {
        return { found: prior.scan, view: this.#coinView(inventory, assert, stop), reused: true };
      }
      const info=await client.node.info({ priority: anchor !== undefined });assert();
      if(!/^[0-9a-f]{96}$/.test(info.chain_id))throw new TenraiWalletError("Invalid public cache chain identity.","rejected");
      if(this.#coinInventory&&this.#coinChain!==info.chain_id){
        await this.#coinInventory.close();this.#coinInventory=undefined;this.#coinCodec?.close();this.#coinCodec=undefined;
      }
      const observed=found??await this.scan(client);assert();
      const funded=new Set(observed.held.map(row=>row.address)),used=new Set(observed.active);
      const observations:CoinObservation[]=observed.observed.map(row=>{
        const path=this.#keys.path(row.address);if(!path)throw new TenraiWalletError("A public observation has no derivation path.","rejected");
        return {...row,...path,funded:funded.has(row.address),used:used.has(row.address)};
      });
      const restore=(row:CoinObservation)=>{
        if(this.address(row.index,row.branch)!==row.address)throw new TenraiWalletError("The retained public path does not belong to this wallet.","rejected");
        if(row.used)this.rememberUsed({receive:row.branch==="receive"?row.index:-1,change:row.branch==="change"?row.index:-1});
      };
      const eventLimit=this.coinOptions.publicCoinEventLimit??200_065_536;
      if(!this.#coinCodec){
        if(!this.wasm)throw new TenraiWalletError("The public checkpoint codec is unavailable.","invalid");
        this.#coinCodec=publicCoinCodec(this.wasm,this.#keys.root(),this.network,this.genesis(),this.account);
      }
      const codec=this.#coinCodec;
      if(codec.chainId!==info.chain_id)throw new TenraiWalletError("The public cache chain differs from the local Genesis.","wrong-network");
      const factory=()=>this.coinOptions.publicCoinStore?this.coinOptions.publicCoinStore(codec.scope)
        :indexedDbPersistentPublicCoinStore(codec.scope,{...(this.coinOptions.publicCoinMaxCoins===undefined?{}:{maxCoins:this.coinOptions.publicCoinMaxCoins})});
      this.#coinInventory=await reopenPublicCoins({rebuild,previous:this.#coinInventory,source:publicCoinScanSource(client),observed:observations,factory,codec,
        observe:tracked=>freshPublicCoinObservations(client,tracked),held:this.#held,restore,budget:eventLimit,cancelled:()=>this.#closed});
      this.#coinChain=info.chain_id;
      this.#coinHeight = this.#coinInventory.finalizedHeight;
      // Restored far-ahead paths also constrain the change index of this exact planning context.
      if(this.#used)for(const branch of ["receive","change"]as const)observed.used[branch]=Math.max(observed.used[branch],this.#used[branch]);
      assert();
      this.#coinScan = { client, scan: observed, receive: this.floor("receive"), change: this.floor("change") };
      return { found: observed, view: this.#coinView(this.#coinInventory, assert, stop), reused: false };
    }catch(error){
      const cache=this.#coinInventory;this.#coinInventory=undefined;this.#coinChain=undefined;this.#coinScan=undefined;
      await cache?.close().catch(()=>{});this.#coinCodec?.close();this.#coinCodec=undefined;stop();throw error;
    }
  }
  #coinView(inventory: ResumableCoinInventory, assert: () => void, stop: () => void): PublicCoinView {
    const call = <T>(work: () => Promise<T>): Promise<T> => this.#trackCoins((async () => {
      assert();
      const result = await work();
      assert();
      return result;
    })());
    return {
      get finalizedHeight() { assert(); return inventory.finalizedHeight; },
      get addresses() { assert(); return inventory.addresses; },
      available: () => call(() => inventory.available(this.heldKeys())),
      get: (key) => call(() => inventory.get(key)),
      visit: (take) => call(() => inventory.visit(take)),
      largest: (count, address) => call(() => inventory.largest(count, address)),
      consolidation: (above) => call(() => inventory.consolidation(above)),
      page: (query) => call(() => inventory.page(query)),
      close: async () => { stop(); },
    };
  }
  async close():Promise<void>{
    this.#closed=true;this.#coinRelease?.();await this.#coinTail;
    await Promise.allSettled([...this.#coinWorking]);
    const cache=this.#coinInventory;this.#coinInventory=undefined;
    try{await cache?.close();}finally{this.#coinCodec?.close();this.#coinCodec=undefined;}
  }

  async cachedAmounts(after: import("./public-coin-store.ts").PublicAmountCursor) {
    await this.#coinTail;
    const cache = this.#coinInventory;
    if (this.#closed || !cache || this.#coinRelease) return { coins: [], nextAfter: null };
    const page = await this.#trackCoins(cache.largestPage({ after, limit: 256 }));
    if (this.#closed || cache !== this.#coinInventory) return { coins: [], nextAfter: null };
    return page;
  }

  /** The largest available outputs, at most 256. Use outputPage to traverse the complete inventory. */
  async outputs(client:TenraiClient,options:{limit?:number;address?:string}={}):Promise<WalletOutput[]>{
    const limit=options.limit??256;
    if(!Number.isSafeInteger(limit)||limit<1||limit>256)throw new TenraiWalletError("Output limit must be 1..256.","invalid");
    const inventory=await this.openCoins(client);
    try{return (await inventory.largest(limit,options.address)).map(coin=>({...coin,height:coin.height??0}));}
    finally{await inventory.close();}
  }
  /** One bounded canonical outpoint page after reconciling the retained account cache. */
  async outputPage(client:TenraiClient,query:import("./public-coin-store.ts").PublicCoinQuery={}):Promise<import("./public-coin-store.ts").PublicCoinPage&{indexedHeight:number}>{
    const inventory=await this.openCoins(client);try{return {...await inventory.page(query),indexedHeight:inventory.finalizedHeight};}finally{await inventory.close();}
  }

  /** Finalized activity of every used address, newest first, one entry per transaction. */
  async activity(client: TenraiClient, options: ActivityOptions = {}): Promise<WalletActivity[]> {
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) {
      throw new TenraiWalletError("limit must be a whole number from 1 to 1000", "invalid");
    }
    const found = await this.scan(client);
    const events = await funds.history(client, found.active, limit);
    return funds.activity(events).slice(0, limit);
  }

  /** Stake positions owned by the wallet's used addresses. */
  async positions(client: TenraiClient): Promise<StakePositionView[]> {
    const found = await this.scan(client);
    const owners = new Set([this.address(0)]);
    for (const branch of ["receive", "change"] as const) {
      for (let index = 0; index <= found.used[branch]; index += 1) {
        owners.add(this.address(index, branch));
      }
    }
    return funds.positions(client, [...owners]);
  }

  /**
   * Answers an address proof request with the key of the requested address, which must be one this
   * wallet derived, such as during a scan. Show the user the address before calling this.
   */
  async proveAddress(request: AddressProofRequest | string, options: { now?: number } = {}): Promise<AddressProofDocument> {
    let fields: AddressProofRequest;
    try {
      fields = readAddressProofRequest(request);
    } catch (error) {
      throw new TenraiWalletError(error instanceof Error ? error.message : "the request is unreadable", "invalid");
    }
    const now = options.now ?? Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new TenraiWalletError("now must be whole Unix seconds", "invalid");
    }
    const path = this.#keys.path(fields.address) ?? this.search(fields.address);
    if (!path) {
      throw new TenraiWalletError(
        "the address does not belong to this wallet, or lies past the addresses it has scanned",
        "invalid",
      );
    }
    try {
      const proof = this.#keys.root().proveAddress(String(this.account), path.branch, String(path.index), JSON.stringify(fields), String(now));
      return JSON.parse(proof) as AddressProofDocument;
    } catch (error) {
      if (error instanceof TenraiWalletError) {
        throw error;
      }
      throw new TenraiWalletError(error instanceof Error ? error.message : "the proof could not be signed", "invalid");
    }
  }

  /** The highest used index of a branch; for receive, the last handed-out one when that is higher. */
  floor(branch: Branch): number {
    const used = this.#used?.[branch] ?? -1;
    return branch === "receive" ? Math.max(used, this.#issued) : used;
  }

  /** Derives addresses up to 100 past the highest used or handed-out index of each branch, looking for `address`. */
  search(address: string): { branch: Branch; index: number } | undefined {
    for (const branch of ["receive", "change"] as const) {
      const last = this.floor(branch) + funds.RESTORE_GAP_LIMIT;
      for (let index = 0; index <= last; index += 1) {
        if (this.address(index, branch) === address) {
          return { branch, index };
        }
      }
    }
    return undefined;
  }

}
