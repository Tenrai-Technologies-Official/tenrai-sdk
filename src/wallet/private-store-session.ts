import {indexedDbOutcomeStore} from "./outcome-store.ts";
import { TenraiWalletError } from "../errors.ts";
import type { PrivateNotesStore } from "./private-notes.ts";

/** Owns one provider's cross-instance lease, including writes/POSTs already started at close. */
export class PrivateStoreSession {
  readonly store: PrivateNotesStore;
  readonly #ownedOutcomes: {close?():void}|undefined;
  readonly #lease: { release(): void | Promise<void> };
  readonly #stopped = new AbortController();
  readonly closed: Promise<void>;
  #resolve!: () => void;
  #reject!: (reason: unknown) => void;
  #closing = false;
  #releasing = false;
  #active = 0;
  #idle: Promise<void> = Promise.resolve();
  #becameIdle: () => void = () => {};

  private constructor(store: PrivateNotesStore, lease: { release(): void | Promise<void> }) {
    this.#lease = lease;
    const outcomes=store.outcomes??(typeof globalThis.indexedDB!=="undefined"?indexedDbOutcomeStore(store.id):undefined);
    this.#ownedOutcomes=store.outcomes===undefined?outcomes:undefined;
    this.closed = new Promise<void>((resolve, reject) => { this.#resolve = resolve; this.#reject = reject; });
    void this.closed.catch(() => {});
    this.store = {
      id:store.id,
      ...(outcomes?{outcomes}:{}),
      ...(store.inventoryPages?{inventoryPages:store.inventoryPages}:{}),
      ...(store.localPages ? { localPages: store.localPages } : {}),
      read: (name) => this.run(() => store.read(name)),
      write: (name, bytes) => this.run(() => store.write(name, bytes)),
    };
  }

  static async acquire(store: PrivateNotesStore): Promise<PrivateStoreSession> {
    if(typeof store.id!=="string"||!/^[a-zA-Z0-9:_-]{1,256}$/.test(store.id))throw new TenraiWalletError("the private store needs a stable lease-scoped identity","rejected");
    if (typeof store.acquireSendsLease !== "function") throw new TenraiWalletError("the private store must provide an exclusive account-session lease", "rejected");
    const lease = await store.acquireSendsLease();
    if (!lease || typeof lease.release !== "function") throw new TenraiWalletError("the private store returned no account-session lease", "invalid");
    return new PrivateStoreSession(store, lease);
  }

  get signal(): AbortSignal { return this.#stopped.signal; }
  assertOpen(): void {
    if (this.#closing) throw new TenraiWalletError("the private store session is closed", "rejected");
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    this.assertOpen();
    if (this.#active === 0) this.#idle = new Promise<void>((resolve) => { this.#becameIdle = resolve; });
    this.#active += 1;
    try { return await work(); }
    finally { this.#active -= 1; if (this.#active === 0) this.#becameIdle(); this.#releaseWhenIdle(); }
  }

  drained(): Promise<void> { return this.#idle; }

  close(): void {
    if (this.#closing) return;
    this.#closing = true;
    this.#stopped.abort(new TenraiWalletError("the private store session closed", "rejected"));
    this.#releaseWhenIdle();
  }

  #releaseWhenIdle(): void {
    if (!this.#closing || this.#active !== 0 || this.#releasing) return;
    this.#releasing = true;
    void Promise.resolve().then(() => {this.#ownedOutcomes?.close?.();return this.#lease.release();}).then(this.#resolve, this.#reject);
  }
}
