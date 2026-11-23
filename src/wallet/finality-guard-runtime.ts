import { finalityGuardBytes, finalityGuardScope, type FinalityGuardStore } from "./finality-guard-store.ts";

export const FINALITY_GUARD_DATABASE = "tenrai-wallet-finality-v1";
export const FINALITY_GUARD_TABLE = "guards";
export const finalityGuardLock = (scope: string): string => `tenrai/wallet-finality/v1/${scope}`;
const MAX_PENDING_RUNS = 8;
const MAX_PENDING_SAVES = 8;
const MAX_REVISION = 0xffff_ffff_ffff_ffffn;

export interface GuardRecord { format: 1; scope: string; revision: string; sealed: Uint8Array; }
export interface GuardLease {
  read(): Promise<GuardRecord | null>;
  save(previous: GuardRecord | null, bytes: Uint8Array): Promise<GuardRecord>;
  release(): Promise<void>;
}
export class FinalityGuardBusyError extends Error {
  constructor() { super("The full-wallet finality guard is in use; retry this short proof section."); this.name = "FinalityGuardBusyError"; }
}
export function sameGuardBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}
export function guardRecord(value: unknown, scope: string): GuardRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The stored finality guard envelope is damaged.");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 4 || row["format"] !== 1 || row["scope"] !== scope || typeof row["revision"] !== "string"
      || !/^[1-9][0-9]{0,19}$/.test(row["revision"]) || BigInt(row["revision"]) > MAX_REVISION) {
    throw new Error("The stored finality guard changed its scope or generation.");
  }
  return { format: 1, scope, revision: row["revision"], sealed: finalityGuardBytes(row["sealed"]) };
}
export function sameGuardRecord(a: GuardRecord | null, b: GuardRecord | null): boolean {
  return a === null || b === null ? a === b : a.scope === b.scope && a.revision === b.revision && sameGuardBytes(a.sealed, b.sealed);
}
export function nextGuardRecord(scope: string, previous: GuardRecord | null, bytes: Uint8Array): GuardRecord {
  const revision = BigInt(previous?.revision ?? "0") + 1n;
  if (revision > MAX_REVISION) throw new Error("The finality guard generation is exhausted.");
  return { format: 1, scope, revision: revision.toString(), sealed: finalityGuardBytes(bytes) };
}

/** Bound local scheduling. The backend lease coordinates instances. */
export class FinalityGuardRuns implements FinalityGuardStore {
  readonly #begin: (scope: string) => Promise<GuardLease>;
  readonly #cleanup: () => Promise<void>;
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #closing = false;
  #closed: Promise<void> | undefined;
  #failure: unknown;
  constructor(begin: (scope: string) => Promise<GuardLease>, cleanup: () => Promise<void>) { this.#begin = begin; this.#cleanup = cleanup; }
  fail(error: unknown): void { this.#failure ??= error ?? new Error("Finality guard storage failed."); }
  #open(): void {
    if (this.#closing) throw new Error("The finality guard store is closed.");
    if (this.#failure !== undefined) throw new Error("Finality guard persistence is uncertain; close and reopen its durable store before continuing.", { cause: this.#failure });
  }
  run<T>(scope: string, work: (sealed: Uint8Array | null, saveExact: (bytes: Uint8Array) => Promise<void>) => Promise<T>): Promise<T> {
    try { this.#open(); finalityGuardScope(scope); if (typeof work !== "function") throw new Error("A finality guard run needs its proof callback."); }
    catch (error) { return Promise.reject(error); }
    if (this.#pending >= MAX_PENDING_RUNS) return Promise.reject(new Error("The bounded finality guard queue is full."));
    this.#pending += 1;
    const result = this.#tail.then(async () => {
      this.#open();
      let lease: GuardLease;
      try { lease = await this.#begin(scope); }
      catch (error) { if (!(error instanceof FinalityGuardBusyError)) this.fail(error); throw error; }
      try { this.#open(); return await this.#owned(scope, lease, work); }
      finally { try { await lease.release(); } catch (error) { this.fail(error); throw error; } }
    });
    const finished = result.finally(() => { this.#pending -= 1; });
    this.#tail = finished.then(() => {}, () => {});
    return finished;
  }
  async #owned<T>(scope: string, lease: GuardLease, work: (sealed: Uint8Array | null, saveExact: (bytes: Uint8Array) => Promise<void>) => Promise<T>): Promise<T> {
    let current: GuardRecord | null;
    try { const read = await lease.read(); current = read === null ? null : guardRecord(read, scope); }
    catch (error) { this.fail(error); throw error; }
    let accepting = true, pending = 0;
    let writes: Promise<void> = Promise.resolve();
    let failure: unknown;
    const saveExact = (value: Uint8Array): Promise<void> => {
      let bytes: Uint8Array;
      try {
        if (!accepting) throw new Error("The finality guard proof section no longer owns its lease.");
        if (pending >= MAX_PENDING_SAVES) throw new Error("The bounded finality guard save queue is full.");
        bytes = finalityGuardBytes(value);
      } catch (error) {
        if (accepting) { failure = error ?? new Error("Finality guard save validation failed."); this.fail(failure); }
        const refused = Promise.reject<void>(error); void refused.catch(() => {}); return refused;
      }
      pending += 1;
      const writing = writes.then(async () => {
        if (failure !== undefined) throw failure;
        try {
          const saved = guardRecord(await lease.save(current, bytes), scope);
          if (!sameGuardBytes(saved.sealed, bytes)) throw new Error("The durable finality guard acknowledgement changed its exact sealed bytes.");
          current = saved;
        } catch (error) { failure = error ?? new Error("Finality guard save failed."); this.fail(failure); throw failure; }
      }).finally(() => { pending -= 1; });
      writes = writing.then(() => {}, () => {});
      void writing.catch(() => {}); // An ignored caller promise still drains and fails the whole run.
      return writing;
    };
    let value!: T, workError: unknown, refused = false;
    try { value = await work(current === null ? null : finalityGuardBytes(current.sealed), saveExact); }
    catch (error) { refused = true; workError = error; }
    accepting = false;
    await writes;
    if (failure !== undefined) throw failure;
    if (refused) throw workError; // A durably saved genuine halt is never rolled back by this error.
    return value;
  }
  close(): Promise<void> {
    this.#closing = true;
    return this.#closed ??= this.#tail.then(this.#cleanup);
  }
}

/** Hold the Web Lock until verification and persistence finish. */
export async function finalityBrowserLease(scope: string, manager: LockManager): Promise<{ release(): Promise<void> }> {
  const name = finalityGuardLock(scope);
  let acquired!: (lease: { release(): Promise<void> }) => void, rejected!: (reason: unknown) => void, unlock!: () => void;
  const ready = new Promise<{ release(): Promise<void> }>((yes, no) => { acquired = yes; rejected = no; });
  const held = new Promise<void>((resolve) => { unlock = resolve; });
  let entered = false;
  const running = manager.request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
    entered = true;
    if (!lock) { rejected(new FinalityGuardBusyError()); return; }
    if (lock.name !== name || lock.mode !== "exclusive") { rejected(new Error("The finality guard acquired another scope or a nonexclusive lease.")); return; }
    let released: Promise<void> | undefined;
    acquired({ release: () => released ??= Promise.resolve().then(() => { unlock(); }).then(() => running) });
    await held;
  });
  void running.then(() => { if (!entered) rejected(new Error("The finality guard provider acknowledged no physical lease.")); }, rejected);
  return ready;
}
