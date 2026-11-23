import { deferred, modelIdbFactory, modelLockManager } from "./browser-model-types.mjs";
/** Request-success/strict commit/abort/OS-owned-lock model; no browser power-loss guarantee. */
export function finalityGuardBrowserModel() {
  /** @type {Map<string, any>} */ const rows = new Map();
  /** @type {Map<string, boolean>} */ const held = new Map();
  /** @type {string[]} */ const events = [];
  /** @type {any[]} */ const transactions = [];
  /** @type {any[]} */ const databases = [];
  let created = false, current = false, relaxed = false, abortNext = false, noOpCommit = false, noOpPut = false, failRead = false;
  /** @type {any} */ let holdWrite;
  /** @param {any} value */ const copy = (value) => value === undefined ? undefined : structuredClone(value);
  function start() { if (!current && transactions.length) { current = true; transactions.shift()(); } }
  /** @param {string} name @param {number} [version] */
  function open(name, version = 1) {
    if (name !== "tenrai-wallet-finality-v1" || version !== 1) throw new Error("unexpected guard database");
    /** @type {any} */ const request = {};
    let closed = false;
    /** @type {any} */ const db = {
      objectStoreNames: { contains: (/** @type {string} */ name) => created && name === "guards" },
      createObjectStore(/** @type {string} */ name) { if (name !== "guards") throw new Error("unexpected guard table"); created = true; },
      close() { closed = true; events.push("close"); },
      transaction(/** @type {string} */ table, /** @type {string} */ mode, /** @type {any} */ options) {
        if (closed || !created || table !== "guards") throw new Error("guard database is closed or malformed");
        const write = mode === "readwrite";
        if (write && options?.durability !== "strict") throw new Error("missing strict write");
        /** @type {any} */ const tx = { durability: relaxed ? "relaxed" : "strict", error: null };
        /** @type {Map<string, any>} */ let working = new Map();
        /** @type {(() => void)[]} */ const waiting = [];
        let entered = false, finished = false, pending = 0, epoch = 0;
        function next() { current = false; queueMicrotask(start); }
        function abort() {
          if (finished) return; finished = true; tx.error ??= new Error("guard transaction aborted"); events.push("abort");
          queueMicrotask(() => { tx.onabort?.(); if (entered) next(); });
        }
        function commit() {
          if (finished) return;
          if (write && abortNext) { abortNext = false; abort(); return; }
          finished = true;
          if (write && !noOpCommit) { rows.clear(); for (const [key, value] of working) rows.set(key, copy(value)); }
          if (write) noOpCommit = false;
          events.push(write ? "durable-commit" : "read-complete"); tx.oncomplete?.(); next();
        }
        function idle() {
          if (pending || finished || !entered) return;
          const observed = ++epoch;
          queueMicrotask(() => {
            if (pending || finished || observed !== epoch) return;
            if (write && holdWrite) { const control = holdWrite; holdWrite = undefined; control.commit = commit; control.abort = abort; control.started(); }
            else commit();
          });
        }
        /** @param {() => any} work */
        function operation(work) {
          /** @type {any} */ const op = {};
          pending += 1; epoch += 1;
          const run = () => queueMicrotask(() => {
            if (!finished) {
              try { op.result = copy(work()); events.push("request-success"); op.onsuccess?.(); }
              catch (error) { op.error = error; tx.error = error; op.onerror?.(); abort(); }
            }
            pending -= 1; idle();
          });
          if (entered) run(); else waiting.push(run);
          return op;
        }
        tx.abort = abort;
        tx.objectStore = () => ({
          get(/** @type {string} */ key) { return operation(() => { if (failRead) { failRead = false; throw new Error("unreadable guard"); } return working.get(key); }); },
          put(/** @type {any} */ value, /** @type {string} */ key) { const snapshot = copy(value); return operation(() => { if (noOpPut) noOpPut = false; else working.set(key, snapshot); return key; }); },
        });
        transactions.push(() => {
          if (finished) { next(); return; }
          entered = true; working = new Map([...rows].map(([key, value]) => [key, copy(value)]));
          for (const run of waiting) run(); idle();
        });
        queueMicrotask(start); return tx;
      },
    };
    databases.push(db); request.result = db;
    queueMicrotask(() => { if (!created) request.onupgradeneeded?.(); request.onsuccess?.(); }); return request;
  }
  const indexedDb = modelIdbFactory(open);
  const lockManager = modelLockManager(held, (event) => events.push(event));
  return { rows, held, events, indexedDb, lockManager,
    relaxWrites(/** @type {boolean} */ value) { relaxed = value; },
    abortNextWrite() { abortNext = true; }, noOpNextCommit() { noOpCommit = true; }, noOpNextPut() { noOpPut = true; }, unreadableNextRead() { failRead = true; },
    versionChange() { for (const db of databases) db.onversionchange?.(); },
    holdNextWrite() {
      const ready = deferred();
      const control = { started: ready.resolve, noticed: ready.promise,
        /** @returns {void} */ commit() { throw new Error("Fixture write has not reached strict commit"); },
        /** @returns {void} */ abort() { throw new Error("Fixture write has not reached its abort boundary"); } };
      holdWrite = control; return control;
    },
  };
}
