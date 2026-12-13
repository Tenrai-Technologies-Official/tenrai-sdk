import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  TenraiApiError,
  TenraiClient,
  TenraiNetworkError,
  TenraiResponseError,
  TenraiTimeoutError,
} from "../src/index.ts";
import { apiError, json, scriptedFetch } from "./support/fetch.ts";

const ID = "ab".repeat(48);
const ADDRESS = "ttrai1qyqszqgpqyqszqgpqyqszqgpqyqszqgp";

test("the default endpoint is the public API and any node URL works", async () => {
  assert.equal(new TenraiClient({ fetch: scriptedFetch([]).fetch }).url, "https://api.tenrai-technologies.org/");
  const { fetch, seen } = scriptedFetch([json({ height: 7 })]);
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch });
  assert.deepEqual(await client.chain.head(), { height: 7 });
  assert.equal(seen[0]?.url.href, "http://127.0.0.1:28701/v1/chain/head");
  assert.equal(seen[0]?.headers.get("accept"), "application/json");
});

test("a path prefix in the URL is kept for every route", async () => {
  const { fetch, seen } = scriptedFetch([json({}), json({})]);
  const client = new TenraiClient({ url: "https://example.org/tenrai/", fetch });
  await client.cuts.list({ before: 10, limit: 5 });
  await client.address.history(ADDRESS, { cursor: "abc_-1", limit: 3 });
  assert.equal(seen[0]?.url.href, "https://example.org/tenrai/v1/cuts?before=10&limit=5");
  assert.equal(seen[1]?.url.href, `https://example.org/tenrai/v1/address/${ADDRESS}/history?cursor=abc_-1&limit=3`);
});

test("history-sync advice uses the node route", async () => {
  const response = { api_version: 1, blocker: null };
  const { fetch, seen } = scriptedFetch([json(response)]);
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch });
  assert.deepEqual(await client.node.historySync(), response);
  assert.equal(seen[0]?.url.href, "http://127.0.0.1:28701/v1/node/history-sync");
});

test("batch routes send the documented bodies", async () => {
  const { fetch, seen } = scriptedFetch([json({}), json({}), json({})]);
  const client = new TenraiClient({ fetch });
  await client.address.changes([ADDRESS], 42);
  await client.transactions.statuses([ID]);
  const head = { chain_id: ID, height: 5, cut_id: ID, state_root: ID, validator_set_id: ID, params_hash: ID };
  await client.proofs.utxos(
    head,
    [
      { transaction_id: "cd".repeat(48), output_index: 0 },
      { transaction_id: ID, output_index: 2 },
      { transaction_id: ID, output_index: 1 },
    ],
  );
  assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), { api_version: 1, addresses: [ADDRESS], after_height: 42 });
  assert.deepEqual(JSON.parse(seen[1]?.body ?? ""), { api_version: 1, transaction_ids: [ID] });
  const { anchor, outpoints } = JSON.parse(seen[2]?.body ?? "");
  assert.deepEqual(anchor, { height: 5, cut_id: ID, state_root: ID, validator_set_id: ID });
  assert.deepEqual(outpoints, [
    { transaction_id: ID, output_index: 1 },
    { transaction_id: ID, output_index: 2 },
    { transaction_id: "cd".repeat(48), output_index: 0 },
  ]);
  assert.equal(seen[0]?.headers.get("content-type"), "application/json");
});

test("key-registry proofs preserve the requested anchor, canonicalize locks, and parse the bounded response", async () => {
  const anchor = { height: 5, cut_id: ID, state_root: "cd".repeat(48), validator_set_id: "ef".repeat(48) };
  const first = "01".repeat(40);
  const second = "02".repeat(40);
  const response = {
    api_version: 1,
    network: "testnet",
    chain_id: ID,
    anchor,
    state_commitment: "03".repeat(842),
    proofs: [
      { lock_commitment: first, record: "04".repeat(1952), proof: "05" },
      { lock_commitment: second, record: null, proof: "06" },
    ],
  };
  const { fetch, seen } = scriptedFetch([json(response)]);
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch });

  assert.deepEqual(await client.proofs.keys(anchor, [second, first]), response);
  assert.equal(seen[0]?.url.href, "http://127.0.0.1:28701/v1/proofs/keys");
  assert.deepEqual(JSON.parse(seen[0]?.body ?? ""), {
    api_version: 1,
    anchor,
    lock_commitments: [first, second],
  });
});

test("key-registry proof responses must match the requested anchor and transport bounds", async () => {
  const anchor = { height: 5, cut_id: ID, state_root: "cd".repeat(48), validator_set_id: "ef".repeat(48) };
  const lock = "01".repeat(40);
  const entry = { lock_commitment: lock, record: null, proof: "05" };
  const base = {
    api_version: 1,
    network: "testnet",
    chain_id: ID,
    anchor,
    state_commitment: "03".repeat(842),
    proofs: [entry],
  };
  const { fetch } = scriptedFetch([
    json({ ...base, anchor: { ...anchor, state_root: "aa".repeat(48) } }),
    json({ ...base, proofs: [{ ...entry, proof: "05".repeat(52_461) }] }),
  ]);
  const client = new TenraiClient({ fetch, retries: 0 });

  await assert.rejects(client.proofs.keys(anchor, [lock]), /changed the requested anchor/);
  await assert.rejects(client.proofs.keys(anchor, [lock]), /exceeds its transport bound/);
});

test("staking rejects retired validator states from a remote service", async () => {
  const validator = {
    validator_id: ID,
    owner_address: ADDRESS,
    owner_nonce: 0,
    state: "jailed",
    exit_request_height: null,
    self_bond_position_id: ID,
    position_capacity: 256,
    live_positions: 1,
    available_position_slots: 255,
    accepting_delegations: false,
    consensus_key_version: 0,
    consensus_public_key: "00".repeat(1952),
    overlay_endpoint_hex: "ab".repeat(24),
    pending_endpoint: null,
    commission_bps: 100,
    pending_commission: null,
    last_heartbeat_epoch: 0,
    activation_epoch: 0,
    activation_height: 0,
    last_attendance_epoch: null,
    jailed_until_epoch: null,
    is_active: true,
    inactive_reasons: [],
    penalty_generation: 0,
    pending_key_activation_epoch: null,
  };
  const list = {
    api_version: 1,
    finalized_height: 5,
    total_bonded: "1",
    minimum_delegation: "1",
    minimum_self_bond: "1",
    validator_capacity: 256,
    available_validator_slots: 255,
    position_capacity: 65_536,
    live_positions: 1,
    available_position_slots: 65_535,
    validators: [validator],
    next_cursor: null,
  };
  const detail = { api_version: 1, finalized_height: 5, validator, self_bond: null };
  const { fetch } = scriptedFetch([json(list), json(detail)]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.staking.validators(), /invalid validator state/);
  await assert.rejects(client.staking.validator(ID), /invalid validator state/);
});

test("staking rejects malformed heartbeat metadata from a remote service", async () => {
  const validator = {
    validator_id: ID,
    owner_address: ADDRESS,
    owner_nonce: 0,
    state: "eligible",
    exit_request_height: null,
    self_bond_position_id: ID,
    position_capacity: 256,
    live_positions: 1,
    available_position_slots: 255,
    accepting_delegations: true,
    consensus_key_version: 0,
    consensus_public_key: "00".repeat(1952),
    overlay_endpoint_hex: "ab".repeat(24),
    pending_endpoint: null,
    commission_bps: 100,
    pending_commission: null,
    last_heartbeat_epoch: 0,
    activation_epoch: 0,
    activation_height: 0,
    last_attendance_epoch: null,
    jailed_until_epoch: null,
    is_active: true,
    inactive_reasons: [],
    penalty_generation: 0,
    pending_key_activation_epoch: null,
  };
  const list = (entry: Record<string, unknown>) => ({
    api_version: 1,
    finalized_height: 5,
    total_bonded: "1",
    minimum_delegation: "1",
    minimum_self_bond: "1",
    validator_capacity: 256,
    available_validator_slots: 255,
    position_capacity: 65_536,
    live_positions: 1,
    available_position_slots: 65_535,
    validators: [entry],
    next_cursor: null,
  });
  const { fetch } = scriptedFetch([
    json(list({ ...validator, consensus_public_key: "00".repeat(1951) })),
    json(list({ ...validator, last_heartbeat_epoch: -1 })),
    json(list({ ...validator, activation_epoch: -1 })),
    json(list({ ...validator, activation_epoch: undefined })),
    json(list({ ...validator, commission_bps: 1 })),
    json(list({ ...validator, commission_bps: 15 })),
    json(list({ ...validator, pending_commission: { bps: 10, activate_after_epoch: -1 } })),
    json(list({ ...validator, activation_height: -1 })),
    json(list({ ...validator, available_position_slots: 256 })),
    json(list({ ...validator, accepting_delegations: false })),
    json(list({ ...validator, pending_commission: { bps: 10, activate_after_epoch: 3, activate_after_height: -1 } })),
    json(list({ ...validator, commission_bps: 0, pending_commission: { bps: 10, activate_after_epoch: 3, activate_after_height: 4 } })),
  ]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.staking.validators(), /consensus public key/);
  await assert.rejects(client.staking.validators(), /last_heartbeat_epoch/);
  await assert.rejects(client.staking.validators(), /activation_epoch/);
  await assert.rejects(client.staking.validators(), /activation_epoch/);
  await assert.rejects(client.staking.validators(), /commission_bps/);
  await assert.rejects(client.staking.validators(), /commission_bps/);
  await assert.rejects(client.staking.validators(), /pending_commission.activate_after_epoch/);
  await assert.rejects(client.staking.validators(), /activation_height/);
  await assert.rejects(client.staking.validators(), /available_position_slots/);
  await assert.rejects(client.staking.validators(), /accepting_delegations/);
  await assert.rejects(client.staking.validators(), /pending_commission.activate_after_height/);
  assert.deepEqual(
    await client.staking.validators(),
    list({ ...validator, commission_bps: 0, pending_commission: { bps: 10, activate_after_epoch: 3, activate_after_height: 4 } }),
  );
});

test("staking validates attendance, jail, and activity metadata from a remote service", async () => {
  const validator = {
    validator_id: ID,
    owner_address: ADDRESS,
    owner_nonce: 0,
    state: "eligible",
    exit_request_height: null,
    self_bond_position_id: ID,
    position_capacity: 256,
    live_positions: 1,
    available_position_slots: 255,
    accepting_delegations: true,
    consensus_key_version: 0,
    consensus_public_key: "00".repeat(1952),
    overlay_endpoint_hex: "ab".repeat(24),
    pending_endpoint: null,
    commission_bps: 100,
    pending_commission: null,
    last_heartbeat_epoch: 0,
    activation_epoch: 0,
    activation_height: 0,
    last_attendance_epoch: null,
    jailed_until_epoch: null,
    is_active: true,
    inactive_reasons: [],
    penalty_generation: 0,
    pending_key_activation_epoch: null,
  };
  const list = (entry: Record<string, unknown>) => ({
    api_version: 1,
    finalized_height: 5,
    total_bonded: "1",
    minimum_delegation: "1",
    minimum_self_bond: "1",
    validator_capacity: 256,
    available_validator_slots: 255,
    position_capacity: 65_536,
    live_positions: 1,
    available_position_slots: 65_535,
    validators: [entry],
    next_cursor: null,
  });
  const { fetch } = scriptedFetch([
    json(list({ ...validator, last_attendance_epoch: -1 })),
    json(list({ ...validator, jailed_until_epoch: -1 })),
    json(list({ ...validator, is_active: "yes" })),
    json(list({ ...validator, is_active: true, inactive_reasons: ["jailed"] })),
    json(list({ ...validator, is_active: false, inactive_reasons: [] })),
    json({ ...list({ ...validator, accepting_delegations: false }), live_positions: 65_536, available_position_slots: 0 }),
    json(list({ ...validator, is_active: false, inactive_reasons: ["jailed", "exit_requested"] })),
    json(list({ ...validator, is_active: false, inactive_reasons: ["unavailable"] })),
    json(list({ ...validator, is_active: false, inactive_reasons: ["exit_requested", "jailed"] })),
    json({
      api_version: 1,
      finalized_height: 5,
      validator: { ...validator, is_active: false, inactive_reasons: ["exit_requested", "jailed"] },
      self_bond: null,
    }),
  ]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.staking.validators(), /last_attendance_epoch/);
  await assert.rejects(client.staking.validators(), /jailed_until_epoch/);
  await assert.rejects(client.staking.validators(), /is_active/);
  await assert.rejects(client.staking.validators(), /is_active/);
  assert.equal((await client.staking.validators()).validators[0]?.is_active, false);
  assert.equal((await client.staking.validators()).validators[0]?.accepting_delegations, false);
  await assert.rejects(client.staking.validators(), /inactive_reasons/);
  await assert.rejects(client.staking.validators(), /inactive_reasons/);
  assert.deepEqual(
    await client.staking.validators(),
    list({ ...validator, is_active: false, inactive_reasons: ["exit_requested", "jailed"] }),
  );
  assert.deepEqual(await client.staking.validator(ID), {
    api_version: 1,
    finalized_height: 5,
    validator: { ...validator, is_active: false, inactive_reasons: ["exit_requested", "jailed"] },
    self_bond: null,
  });
});

test("a validator's positions come as pages with totals over all of them", async () => {
  const page = {
    api_version: 1,
    finalized_height: 5,
    validator_id: ID,
    total_bonded: "1700",
    self_bonded: "1000",
    delegated: "700",
    stakers: 2,
    position_capacity: 256,
    live_positions: 3,
    available_position_slots: 253,
    positions: [],
    next_cursor: null,
  };
  const { fetch, seen } = scriptedFetch([json(page), json(page)]);
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch });
  assert.deepEqual(await client.staking.validatorPositions(ID), page);
  await client.staking.validatorPositions(ID, { cursor: ID, limit: 2 });
  assert.equal(seen[0]?.url.href, `http://127.0.0.1:28701/v1/staking/validators/${ID}/positions`);
  assert.equal(seen[1]?.url.href, `http://127.0.0.1:28701/v1/staking/validators/${ID}/positions?cursor=${ID}&limit=2`);
  assert.throws(() => client.staking.validatorPositions("../admin"), /validatorId/);
  assert.equal(seen.length, 2);
});

test("validator slash status uses its dedicated route and checks the retained record", async () => {
  const status = {
    api_version: 1,
    finalized_height: 5,
    validator_id: ID,
    active_forfeiture: {
      self_bond_position_id: "cd".repeat(48),
      evidence_id: "ef".repeat(48),
      evidence_height: 3,
      applied_height: 5,
      retire_height: 105,
      position_count: 2,
      burned_principal: "100",
    },
  };
  const { fetch, seen } = scriptedFetch([json(status), json({ ...status, validator_id: "ff".repeat(48) })]);
  const client = new TenraiClient({ url: "http://127.0.0.1:28701/", fetch, retries: 0 });
  assert.deepEqual(await client.staking.validatorSlash(ID), status);
  assert.equal(seen[0]?.url.href, `http://127.0.0.1:28701/v1/staking/validators/${ID}/slash`);
  await assert.rejects(client.staking.validatorSlash(ID), /slash status id/);
});

test("staking validates validator uptime from a remote service", async () => {
  const validator = (entry: Record<string, unknown> = {}) => ({
    validator_id: ID,
    committee_cuts: 10,
    signed_cuts: 4,
    first_signed_height: 4,
    last_signed_height: 11,
    ...entry,
  });
  const uptime = (validators: unknown = [validator()]) => ({
    api_version: 1,
    finalized_height: 12,
    from_height: 3,
    cuts: 10,
    target_cut_interval_millis: 2_500,
    validators,
  });
  const duplicate = validator();
  const { fetch } = scriptedFetch([
    json(uptime([validator({ signed_cuts: 11 })])),
    json(uptime([validator({ first_signed_height: null })])),
    json(uptime([validator({ signed_cuts: 0 })])),
    json({ ...uptime(), target_cut_interval_millis: 0 }),
    json(uptime([])),
    json(uptime([duplicate, duplicate])),
  ]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.staking.uptime(), /uptime cuts/);
  await assert.rejects(client.staking.uptime(), /uptime signed heights/);
  await assert.rejects(client.staking.uptime(), /uptime signed heights/);
  await assert.rejects(client.staking.uptime(), /target_cut_interval_millis/);
  assert.deepEqual(await client.staking.uptime(), uptime([]));
  await assert.rejects(client.staking.uptime(), /duplicate validator uptime/);
});

test("staking requires canonical reward eligibility on every position", async () => {
  const position = {
    position_id: ID,
    validator_id: ID,
    owner_address: ADDRESS,
    reward_address: ADDRESS,
    principal: "1",
    position_nonce: 0,
    kind: "delegated",
    state: "bonded",
    future_rewards_eligible: true,
    exit_request_height: null,
    withdrawable_after_height: null,
    cuts_until_withdrawable: null,
    estimated_millis_until_withdrawable: null,
  };
  const detail = (entry: Record<string, unknown>) => ({ api_version: 1, finalized_height: 5, position: entry });
  const { fetch } = scriptedFetch([
    json(detail({ ...position, future_rewards_eligible: false })),
    json(detail(position)),
  ]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.staking.position(ID), /future_rewards_eligible/);
  assert.deepEqual(await client.staking.position(ID), detail(position));
});

test("inputs that could reshape a URL are refused before any request", async () => {
  const { fetch, seen } = scriptedFetch([]);
  const client = new TenraiClient({ fetch });
  assert.throws(() => client.transactions.get("../node/info"), TypeError);
  assert.throws(() => client.blocks.get(ID.toUpperCase()), TypeError);
  assert.throws(() => client.address.balance("trai1/../../v1/node"), TypeError);
  assert.throws(() => client.cuts.get(-1), RangeError);
  assert.throws(() => client.cuts.get(1.5), RangeError);
  assert.throws(() => client.address.utxos(ADDRESS, { cursor: "a b" }), TypeError);
  assert.throws(() => client.address.balances([]), RangeError);
  assert.throws(() => client.address.balances(Array(65).fill(ADDRESS)), RangeError);
  assert.throws(() => client.transactions.submit("ABCD"), TypeError);
  assert.throws(
    () => client.proofs.utxos({ height: 1, cut_id: ID, state_root: ID, validator_set_id: ID }, [
      { transaction_id: ID, output_index: 1 },
      { transaction_id: ID, output_index: 1 },
    ]),
    RangeError,
  );
  const anchor = { height: 1, cut_id: ID, state_root: ID, validator_set_id: ID };
  const lock = "ab".repeat(40);
  assert.throws(() => client.proofs.keys(anchor, []), RangeError);
  assert.throws(() => client.proofs.keys(anchor, Array(6).fill(lock)), RangeError);
  assert.throws(() => client.proofs.keys(anchor, [lock, lock]), RangeError);
  assert.throws(() => client.proofs.keys(anchor, [lock.toUpperCase()]), TypeError);
  assert.throws(() => new TenraiClient({ url: "ftp://example.org", fetch }), TypeError);
  assert.throws(() => new TenraiClient({ url: "https://user:secret@example.org", fetch }), TypeError);
  assert.equal(seen.length, 0);
});

test("error documents become TenraiApiError with their code", async () => {
  const { fetch } = scriptedFetch([apiError(404, "not_found", "no such transaction")]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.transactions.status(ID), (error: unknown) => {
    assert.ok(error instanceof TenraiApiError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "not_found");
    assert.equal(error.message, "no such transaction");
    assert.equal(error.retryable, false);
    return true;
  });
});

test("a refused transaction names what became of it", async () => {
  const refusal = (status: number, reason: unknown) =>
    json({ api_version: 1, code: "conflict", message: "refused", retry_after_millis: null, reason }, status);
  const { fetch } = scriptedFetch([
    refusal(409, "input_pooled"),
    refusal(409, "something_newer"),
    refusal(400, "input_missing"),
    apiError(409, "conflict", "the UTXO snapshot advanced; restart the scan"),
  ]);
  const client = new TenraiClient({ fetch, retries: 0 });
  const reasons: unknown[] = [];
  for (let round = 0; round < 4; round += 1) {
    await assert.rejects(client.transactions.submit("00ff"), (error: unknown) => {
      assert.ok(error instanceof TenraiApiError);
      reasons.push(error.reason);
      return true;
    });
  }
  assert.deepEqual(reasons, ["input_pooled", undefined, undefined, undefined]);
});

test("a proxy error without a document still maps to a code", async () => {
  const { fetch } = scriptedFetch([new Response("<html>Bad Gateway</html>", { status: 502 })]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.node.info(), (error: unknown) => {
    assert.ok(error instanceof TenraiApiError);
    assert.equal(error.code, "unavailable");
    assert.equal(error.retryable, true);
    return true;
  });
});

test("reads repeat after 503 and honour the server's delay", async () => {
  const { fetch, seen } = scriptedFetch([apiError(503, "unavailable", "busy", 20), json({ ok: true })]);
  const client = new TenraiClient({ fetch, retries: 2 });
  const started = Date.now();
  assert.deepEqual(await client.mempool.info(), { ok: true });
  assert.equal(seen.length, 2);
  assert.ok(Date.now() - started >= 15);
});

test("reads repeat after a lost connection, submissions do not", async () => {
  const lost = () => new TypeError("fetch failed");
  const reads = scriptedFetch([lost(), json({ synced: true })]);
  assert.deepEqual(await new TenraiClient({ fetch: reads.fetch }).node.sync(), { synced: true });

  const submits = scriptedFetch([lost(), json({ transaction_id: ID })]);
  await assert.rejects(new TenraiClient({ fetch: submits.fetch }).transactions.submit("00ff"), TenraiNetworkError);
  assert.equal(submits.seen.length, 1);

  const refused = scriptedFetch([apiError(429, "rate_limited", "slow down", 10), json({ transaction_id: ID })]);
  assert.deepEqual(await new TenraiClient({ fetch: refused.fetch }).transactions.submit("00ff"), { transaction_id: ID });
  assert.equal(JSON.parse(refused.seen[1]?.body ?? "").wire_hex, "00ff");
});

test("a submission is not repeated after a proxy error, which may come after the node took it", async () => {
  const proxied = scriptedFetch([new Response("<html>504 Gateway Time-out</html>", { status: 504 }), json({})]);
  await assert.rejects(new TenraiClient({ fetch: proxied.fetch }).transactions.submit("00ff"), { status: 504 });
  assert.equal(proxied.seen.length, 1);
});

test("the api target limits requests, a node target does not", async () => {
  const held: Array<() => void> = [];
  const waiting = (): Promise<Response> => new Promise((resolve) => held.push(() => resolve(json({}))));
  const slow = scriptedFetch(Array.from({ length: 5 }, () => waiting));
  const limited = new TenraiClient({ fetch: slow.fetch, maxConcurrent: 2 });
  const reads = Array.from({ length: 5 }, () => limited.chain.head());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(slow.seen.length, 2);
  while (held.length > 0) {
    held.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await Promise.all(reads);
  assert.equal(slow.seen.length, 5);

  const timed = async (options: { target?: "api" | "node" }): Promise<number> => {
    const { fetch } = scriptedFetch(Array.from({ length: 25 }, () => json({})));
    const client = new TenraiClient({ fetch, ...options });
    const started = Date.now();
    await Promise.all(Array.from({ length: 25 }, () => client.chain.head()));
    return Date.now() - started;
  };
  const api = await timed({});
  const node = await timed({ target: "node" });
  assert.ok(api >= 400, `25 reads took ${api} ms through the api target`);
  assert.ok(node < 200, `25 reads took ${node} ms on a node target`);
  assert.throws(() => new TenraiClient({ target: "gateway" as "api" }), TypeError);
});

test("one refusal holds back every read, which then go one by one", async () => {
  const started: number[] = [];
  let active = 0;
  let most = 0;
  let refusedAt = 0;
  let afterRefusal = 0;
  const fetcher = (async () => {
    const first = started.push(performance.now()) === 1;
    active += 1;
    most = Math.max(most, active);
    if (refusedAt > 0) {
      afterRefusal = Math.max(afterRefusal, active);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    if (!first) {
      return json({ fine: true });
    }
    refusedAt = performance.now();
    return apiError(429, "rate_limited", "slow down", 100);
  }) as typeof fetch;
  const client = new TenraiClient({ fetch: fetcher });
  const reads = await Promise.all(Array.from({ length: 6 }, () => client.chain.head()));
  assert.equal(reads.length, 6);
  assert.equal(most, 4);
  assert.equal(started.length, 7);
  const later = started.slice(4);
  assert.ok((later[0] ?? 0) - refusedAt >= 100, "the requests wait for what the service asked");
  for (let index = 1; index < later.length; index += 1) {
    assert.ok((later[index] ?? 0) - (later[index - 1] ?? 0) >= 395, "after a refusal requests keep their distance");
  }
  assert.equal(afterRefusal, 1);
});

test("a read is not repeated past its limit, and the refusal still holds back the others", async () => {
  const { fetch, seen } = scriptedFetch([apiError(429, "rate_limited", "slow down", 80), json({ fine: true })]);
  const client = new TenraiClient({ fetch, retries: 0 });
  await assert.rejects(client.chain.head(), { status: 429 });
  const before = performance.now();
  await client.chain.head();
  assert.ok(performance.now() - before >= 70, "the next read waits for the refusal's time");
  assert.equal(seen.length, 2);
});

test("the api target sends one submission at a time", async () => {
  const held: Array<() => void> = [];
  const waiting = (): Promise<Response> => new Promise((resolve) => held.push(() => resolve(json({ transaction_id: ID }))));
  const { fetch, seen } = scriptedFetch([waiting, waiting]);
  const client = new TenraiClient({ fetch });
  const both = Promise.all([client.transactions.submit("00ff"), client.transactions.submit("00ee")]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen.length, 1);
  held.shift()?.();
  await waitUntil(() => held.length === 1);
  held.shift()?.();
  await both;
  assert.equal(seen.length, 2);
});

async function waitUntil(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries += 1) {
    assert.ok(tries < 400, "condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a slow server times out", async () => {
  const { fetch } = scriptedFetch([() => new Promise<Response>(() => {})]);
  const client = new TenraiClient({ fetch, timeoutMillis: 30, retries: 0 });
  await assert.rejects(client.chain.rates(), TenraiTimeoutError);
});

test("oversized and non-JSON answers are refused", async () => {
  const big = scriptedFetch([new Response("x".repeat(2_000), { status: 200 })]);
  await assert.rejects(new TenraiClient({ fetch: big.fetch, maxResponseBytes: 1_000 }).node.info(), TenraiResponseError);
  const html = scriptedFetch([new Response("<html></html>", { status: 200 })]);
  await assert.rejects(new TenraiClient({ fetch: html.fetch }).node.info(), TenraiResponseError);
});

test("health reads the plain text answer", async () => {
  const { fetch, seen } = scriptedFetch([new Response("ok", { status: 200 })]);
  assert.equal(await new TenraiClient({ fetch }).health(), true);
  assert.equal(seen[0]?.url.pathname, "/health");
});

test("a redirect is refused, so a request and its headers never reach another server", async () => {
  let reached = 0;
  const elsewhere = createServer((_, response) => {
    reached += 1;
    response.end("ok");
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  const target = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/health`;
  const redirecting = createServer((_, response) => {
    response.writeHead(302, { location: target }).end();
  });
  await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
  try {
    const client = new TenraiClient({
      url: `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`,
      target: "node",
      retries: 0,
      headers: { authorization: "Bearer secret" },
    });
    await assert.rejects(client.health(), TenraiNetworkError);
    assert.equal(reached, 0);
  } finally {
    for (const server of [redirecting, elsewhere]) {
      server.closeAllConnections();
      server.close();
    }
  }
});

test("a caller's abort signal stops the request", async () => {
  const controller = new AbortController();
  const { fetch } = scriptedFetch([() => new Promise<Response>(() => {})]);
  const pending = new TenraiClient({ fetch }).fees.estimate({ signal: controller.signal });
  setTimeout(() => controller.abort(new Error("stop")), 10);
  await assert.rejects(pending, /stop/);
});
