// Component/scheduling helpers only. They do not stand in for browser power-loss or QC proofs.

/** @template T @param {T|null|undefined} value @param {string} label @returns {T} */
export function required(value, label) {
  if (value === undefined || value === null) throw new Error(`Missing fixture ${label}`);
  return value;
}

/** @returns {{promise:Promise<void>,resolve:()=>void}} */
export function deferred() {
  /** @type {()=>void} */ let resolve = () => { throw new Error("Uninitialized fixture gate"); };
  /** @type {Promise<void>} */ const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve: () => resolve() };
}

/**
 * Supply the actual modeled open/cmp operations. Other factory operations deliberately fail.
 * @param {IDBFactory['open']} open
 * @param {IDBFactory['cmp']} [compare]
 * @returns {IDBFactory}
 */
export function modelIdbFactory(open, compare) {
  return {
    open,
    cmp: compare ?? (() => { throw new Error("IDB comparison is not modeled here"); }),
    async databases() { throw new Error("IDB database enumeration is not modeled here"); },
    deleteDatabase() { throw new Error("IDB database deletion is not modeled here"); },
  };
}

/**
 * Both Web Locks overloads exist; this model accepts only the policy production providers use.
 * @param {Map<string,boolean>} held
 * @param {(event:'lease'|'unlock')=>void} [event]
 * @returns {LockManager}
 */
export function modelLockManager(held, event = () => {}) {
  /**
   * @template T
   * @param {string} name
   * @param {LockOptions|LockGrantedCallback<T>} optionsOrWork
   * @param {LockGrantedCallback<T>} [callback]
   * @returns {Promise<Awaited<T>>}
   */
  async function request(name, optionsOrWork, callback) {
    /** @type {LockOptions} */
    const options = typeof optionsOrWork === "function" ? {} : optionsOrWork;
    const work = typeof optionsOrWork === "function" ? optionsOrWork : callback;
    if (!work || options.mode !== "exclusive" || options.ifAvailable !== true || options.steal || options.signal) {
      throw new Error("Unmodeled Web Locks policy; exclusive ifAvailable ownership is required");
    }
    if (held.has(name)) return await work(null);
    held.set(name, true); event("lease");
    try { return await work({ name, mode: "exclusive" }); }
    finally { held.delete(name); event("unlock"); }
  }
  return {
    request,
    async query() {
      /** @type {LockInfo[]} */ const locks = [];
      for (const name of held.keys()) locks.push({ name, mode: "exclusive" });
      return { held: locks, pending: [] };
    },
  };
}

/** Complete constructor shape, with only bounded ranges modeled by these providers. */
export class ModelKeyRange {
  /** @param {any} [lower] @param {any} [upper] @param {boolean} [lowerOpen] @param {boolean} [upperOpen] @param {boolean} [modeled] */
  constructor(lower, upper, lowerOpen = false, upperOpen = false, modeled = false) {
    if (!modeled) throw new Error("Direct IDBKeyRange construction is not modeled");
    this.lower = lower; this.upper = upper; this.lowerOpen = lowerOpen; this.upperOpen = upperOpen;
  }
  /** @param {any} lower @param {any} upper @param {boolean} [lowerOpen] @param {boolean} [upperOpen] */
  static bound(lower, upper, lowerOpen = false, upperOpen = false) { return new ModelKeyRange(lower, upper, lowerOpen, upperOpen, true); }
  /** @param {any} _lower @param {boolean} [_open] @returns {ModelKeyRange} */
  static lowerBound(_lower, _open) { throw new Error("IDB lowerBound is not modeled"); }
  /** @param {any} _upper @param {boolean} [_open] @returns {ModelKeyRange} */
  static upperBound(_upper, _open) { throw new Error("IDB upperBound is not modeled"); }
  /** @param {any} _value @returns {ModelKeyRange} */
  static only(_value) { throw new Error("IDB only is not modeled"); }
  /** @param {any} _key @returns {boolean} */
  includes(_key) { throw new Error("IDBKeyRange.includes is not modeled"); }
}
