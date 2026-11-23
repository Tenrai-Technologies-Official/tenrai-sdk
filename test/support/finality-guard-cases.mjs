import { deferred, required } from "./browser-model-types.mjs";
import { finalityGuardBrowserModel } from "./finality-guard-browser.mjs";

const SCOPE = "wallet-root:abc:chain:" + "12".repeat(48) + ":genesis:" + "34".repeat(48);
const bytes = (/** @type {number} */ value) => new Uint8Array(64).fill(value);
/** @param {any} test @param {any} assert @param {any} factory */
export function finalityGuardProviderCases(test, assert, factory) {
  test("global opaque finality survives close/reopen and two accounts observe the same latest generation", async () => {
    const model = finalityGuardBrowserModel(), a = factory(model), b = factory(model);
    await a.run(SCOPE, async (/** @type {any} */ sealed, /** @type {any} */ save) => { assert.equal(sealed, null); await save(bytes(1)); });
    await b.run(SCOPE, async (/** @type {any} */ sealed, /** @type {any} */ save) => { assert.deepEqual(sealed, bytes(1)); await save(bytes(2)); });
    await a.close(); await b.close();
    const reopened = factory(model);
    await reopened.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(2)));
    assert.equal(model.rows.size, 1); assert.equal(model.rows.get(SCOPE).revision, "2"); await reopened.close();
  });
  test("a durably saved opaque halt survives the proof callback rejecting its financial result", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    await assert.rejects(store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { await save(bytes(7)); throw new Error("verified conflict already sealed"); }), /already sealed/);
    await store.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(7)));
    await store.close(); const next = factory(model);
    await next.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(7))); await next.close();
  });
  test("request success does not ACK or release a lease before strict transaction commit and readback", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model), other = factory(model), control = model.holdNextWrite();
    let acknowledged = false;
    const writing = store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { await save(bytes(3)); acknowledged = true; });
    await control.noticed; assert.equal(acknowledged, false); assert.equal(model.rows.size, 0);
    const closed = store.close(); assert.equal(model.held.size, 1);
    await assert.rejects(other.run(SCOPE, async () => {}), /in use|another tab/);
    control.commit(); await writing; await closed; assert.equal(acknowledged, true); assert.equal(model.held.size, 0);
    await other.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(3))); await other.close();
  });
  test("a failed or uncertain write latches this provider until reopen and never substitutes absence", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(1)));
    model.abortNextWrite(); await assert.rejects(store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(2))));
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/); await store.close();
    const reopened = factory(model); await reopened.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(1))); await reopened.close();
  });
  for (const method of ["noOpNextPut", "noOpNextCommit"]) test("a false persistence acknowledgement is refused: " + method, async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(1)));
    /** @type {any} */ const faults = model; faults[method]();
    await assert.rejects(store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(2))));
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/);
    assert.deepEqual(model.rows.get(SCOPE).sealed, bytes(1)); await store.close();
  });
  test("relaxed browser durability cannot become an exact guard ACK", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model); model.relaxWrites(true);
    await assert.rejects(store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(1))), /strict/);
    assert.equal(model.rows.size, 0); model.relaxWrites(false);
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/); await store.close();
  });
  test("two tab instances cannot merge the same old guard concurrently but can progress between sections", async () => {
    const model = finalityGuardBrowserModel(), a = factory(model), b = factory(model);
    const gate = deferred(), started = deferred();
    const running = a.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { started.resolve(); await gate.promise; await save(bytes(1)); });
    await started.promise; await assert.rejects(b.run(SCOPE, async () => assert.fail("no physical ownership")), /in use|another tab/);
    await b.run(SCOPE + ":another-genesis", async (/** @type {any} */ sealed, /** @type {any} */ save) => { assert.equal(sealed, null); await save(bytes(9)); });
    gate.resolve(); await running;
    await b.run(SCOPE, async (/** @type {any} */ sealed, /** @type {any} */ save) => { assert.deepEqual(sealed, bytes(1)); await save(bytes(2)); });
    assert.equal(model.rows.size, 2); await a.close(); await b.close();
  });
  test("save callback lifetime is exact and cannot overwrite a later account's guard", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    /** @type {((bytes:Uint8Array)=>Promise<void>)|undefined} */
    let stale;
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { stale = save; await save(bytes(1)); });
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(2)));
    await assert.rejects(required(stale,"expired save callback")(bytes(3)), /no longer owns/);
    assert.deepEqual(model.rows.get(SCOPE).sealed, bytes(2)); await store.close();
  });
  test("Buffer inputs and returned sealed bytes have no mutable persistence aliases", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model), original = Buffer.alloc(64, 7);
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { const writing = save(original); original.fill(9); await writing; });
    await store.run(SCOPE, async (/** @type {any} */ sealed) => { assert.deepEqual(sealed, bytes(7)); sealed.fill(2); });
    await store.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(7))); await store.close();
  });
  test("wrong envelope scope, generation and corrupted bytes are errors, never a fresh guard", async () => {
    for (const corrupted of [{ format: 1, scope: "other", revision: "1", sealed: bytes(1) }, { format: 1, scope: SCOPE, revision: "0", sealed: bytes(1) }, { format: 1, scope: SCOPE, revision: "18446744073709551616", sealed: bytes(1) }, { format: 1, scope: SCOPE, revision: "1", sealed: new Uint8Array(1) }]) {
      const model = finalityGuardBrowserModel(); model.rows.set(SCOPE, corrupted); const store = factory(model);
      await assert.rejects(store.run(SCOPE, async () => assert.fail("damaged state is not absence")));
      assert.deepEqual(model.rows.get(SCOPE), corrupted); await store.close();
    }
  });
  test("external stale generation changes are detected before replacing an opaque guard", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(1)));
    await assert.rejects(store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { model.rows.set(SCOPE, { format: 1, scope: SCOPE, revision: "2", sealed: bytes(9) }); await save(bytes(3)); }), /changed outside/);
    assert.deepEqual(model.rows.get(SCOPE).sealed, bytes(9)); await store.close();
  });
  test("an unreadable database and a failed unawaited save cannot escape as successful runs", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model); model.unreadableNextRead();
    await assert.rejects(store.run(SCOPE, async () => assert.fail("unreadable is not null"))); await store.close();
    const next = factory(model); model.abortNextWrite();
    await assert.rejects(next.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { void save(bytes(1)); return "not a durable ACK"; }));
    assert.equal(model.rows.size, 0); await next.close();
  });
  test("the run queue is finite and close drains a physically started section before cleanup", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    const gate = deferred(), started = deferred();
    const first = store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => { started.resolve(); await gate.promise; await save(bytes(1)); });
    await started.promise; const queued = Array.from({ length: 7 }, () => store.run(SCOPE, async () => {})); const drained = Promise.allSettled(queued);
    await assert.rejects(store.run(SCOPE, async () => {}), /queue is full/); const closed = store.close();
    assert.equal(model.held.size, 1); gate.resolve(); await first; await drained; await closed;
    assert.equal(model.held.size, 0); assert.deepEqual(model.rows.get(SCOPE).sealed, bytes(1));
  });
  test("scope and ciphertext transport bounds fail closed without an account-local fallback", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    for (const scope of ["", "a".repeat(513), "root\naccount", "root\u0000", "\u00c3\u0192\u00c2\u00b6"]) await assert.rejects(store.run(scope, async () => {}));
    assert.equal(model.held.size, 0); await store.close();
    for (const value of [new Uint8Array(39), new Uint8Array(65_537), ...(typeof SharedArrayBuffer === "undefined" ? [] : [new Uint8Array(new SharedArrayBuffer(64))])]) {
      const next = factory(model); await assert.rejects(next.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(value))); await next.close();
    }
    assert.throws(() => factory({ indexedDb: model.indexedDb, lockManager: {} }), /Web Locks/);
  });
  test("the save queue stays bounded while a physical write remains pending", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model), control = model.holdNextWrite();
    const running = store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => {
      const first = save(bytes(1)); await control.noticed;
      const pending = Array.from({ length: 7 }, () => save(bytes(2)));
      const settled = Promise.allSettled(pending);
      await assert.rejects(save(bytes(9)), /save queue is full/);
      control.commit(); await first; await settled;
    });
    await assert.rejects(running, /save queue is full/);
    await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/);
    assert.deepEqual(model.rows.get(SCOPE).sealed, bytes(1)); await store.close();
  });
  test("the exact maximum sealed size and maximum opaque scope are stored without truncation", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model), full = new Uint8Array(65_536);
    full[0] = 7; full[65_535] = 255;
    await store.run("x".repeat(512), async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(full));
    await store.run("x".repeat(512), async (/** @type {any} */ sealed) => assert.deepEqual(sealed, full)); await store.close();
  });
  test("a failed proof without a save cannot itself turn untrusted errors into a persistent halt", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    await assert.rejects(store.run(SCOPE, async () => { throw new Error("invalid unsigned upstream response"); }), /upstream/);
    await store.run(SCOPE, async (/** @type {any} */ sealed, /** @type {any} */ save) => { assert.equal(sealed, null); await save(bytes(1)); });
    await store.close();
  });
  test("noop or incorrectly scoped physical lease providers cannot acknowledge guard ownership", async () => {
    const model = finalityGuardBrowserModel();
    for (const manager of [
      { async request() {} },
      { async request(/** @type {any} */ _name, /** @type {any} */ _options, /** @type {any} */ work) { return work({ name: "another-wallet", mode: "exclusive" }); } },
    ]) {
      const store = factory({ indexedDb: model.indexedDb, lockManager: manager });
      await assert.rejects(store.run(SCOPE, async () => assert.fail("no real scoped lease"))); await store.close();
    }
    assert.equal(model.rows.size, 0);
  });
  test("schema version change refuses new writes and preserves durable prior generations for reopen", async () => {
    const model = finalityGuardBrowserModel(), store = factory(model);
    await store.run(SCOPE, async (/** @type {any} */ _sealed, /** @type {any} */ save) => save(bytes(1)));
    model.versionChange(); await assert.rejects(store.run(SCOPE, async () => {}), /uncertain/); await store.close();
    const next = factory(model); await next.run(SCOPE, async (/** @type {any} */ sealed) => assert.deepEqual(sealed, bytes(1))); await next.close();
  });
}
