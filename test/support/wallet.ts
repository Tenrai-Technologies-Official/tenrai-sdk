import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TenraiClient, parseTrai, type FeeEstimate, type NodeInfo, type TransactionManifest } from "../../src/index.ts";
import { Wallet } from "../../src/wallet/index.ts";
import { protocolBindings } from "../../src/wallet/runtime.ts";
import { apiError, json, routedFetch, type Handler } from "./fetch.ts";
import { cut } from "./node.ts";

export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

export const vectors = fixture("wallet-derivation-v1.json") as {
  cases: {
    name: string;
    mnemonic: string;
    passphrase: string;
    account: number;
    branch: number;
    index: number;
    fingerprint: string;
    address_development: string;
  }[];
};

export const manifest = fixture("manifest-testnet.json") as TransactionManifest;

export const estimate = fixture("fee-estimate.json") as FeeEstimate;

export const selection = fixture("coin-selection-v1.json") as {
  cases: {
    name: string;
    target: string;
    limit: number;
    registered: string[];
    fill?: { inline: string; referenced: string };
    coins: { address: string; transaction_id: string; output_index: number; amount: string }[];
    expected: { selected?: { transaction_id: string; output_index: number }[]; error?: string; available?: string };
  }[];
};

export const MNEMONIC = vectors.cases[0]?.mnemonic ?? "";

/** The node's own description on the chain of `of`, as the wallet reads it before its coin inventory. */
export function nodeInfo(of: TransactionManifest = manifest): NodeInfo {
  return { api_version: 1, network: of.network, chain_id: of.chain_id, protocol_version: of.protocol_version,
    params_hash: of.params_hash, node_version: "wallet-fixture", identity: "00".repeat(32), storage_mode: "full",
    history_floor: 0, address_index_height: 100, finalized: of.finalized, started_at_millis: 0 };
}

/** One `GET /v1/address/{owner}/utxos` page of `coins` in outpoint order, at the fixtures' anchor. */
export function utxoPage(owner: string, coins: readonly { outpoint: { transaction_id: string; output_index: number } }[], url: URL,
  height = 100): Response {
  // Moving pages name the last outpoint they hold in `after`; numbered pages count from `cursor`.
  const after = url.searchParams.get("after"), offset = Number(url.searchParams.get("cursor") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "256");
  const ordered = [...coins].sort((a, b) => a.outpoint.transaction_id.localeCompare(b.outpoint.transaction_id) || a.outpoint.output_index - b.outpoint.output_index)
    .filter((coin) => after === null || coin.outpoint.transaction_id + coin.outpoint.output_index.toString(16).padStart(8, "0") > after);
  const end = Math.min(ordered.length, offset + limit);
  return json({ api_version: 1, network: manifest.network, address: owner, anchor: { height, cut_id: "a".repeat(96), state_root: "c".repeat(96) },
    utxos: ordered.slice(offset, end), next_cursor: end < ordered.length ? String(end) : null });
}

/** `POST /v1/address/history-range` of a chain on which nothing happened since the fixtures' anchor. */
export function historyRange(body: unknown): Response {
  const request = body as { at_height: number; addresses: { address: string }[] };
  return json({ api_version: 1, at_height: request.at_height, indexed_height: Math.max(100, request.at_height), history_from: 0,
    events: [], completed: request.addresses.map((row) => row.address), next_cursor: null });
}

export function node(wallet: Wallet, options: { coins?: bigint[]; registered?: boolean; estimate?: FeeEstimate } = {}) {
  const owner = wallet.address(0);
  const coins = (options.coins ?? [300_000_000n, 200_000_000n]).map((amount, index) => ({
    outpoint: { transaction_id: String(index + 1).repeat(96).slice(0, 96), output_index: index },
    amount: amount.toString(),
    created_finalized_height: 10,
    source: "regular",
  }));
  const total = coins.reduce((sum, coin) => sum + BigInt(coin.amount), 0n);
  const asked = (body: unknown) => (body as { addresses: string[] }).addresses;
  const routes: Record<string, Handler> = {
    "GET /v1/transactions/manifest": () => json(manifest),
    "GET /v1/node/info": () => json(nodeInfo()),
    "GET /v1/fees/estimate": () => json(options.estimate ?? estimate),
    "POST /v1/address/changes": ({ body }) =>
      json({
        api_version: 1,
        after_height: 0,
        indexed_height: 100,
        changes: asked(body).includes(owner)
          ? [{ address: owner, finalized_height: 10, received: [], spent: [], balance: total.toString(), utxos: coins.length }]
          : [],
        resync: [],
      }),
    "POST /v1/address/balances": ({ body }) =>
      json({
        api_version: 1,
        indexed_height: 100,
        balances: asked(body).map((address) =>
          address === owner
            ? { address, balance: total.toString(), utxos: coins.length }
            : { address, balance: "0", utxos: 0 },
        ),
      }),
    "POST /v1/address/utxos": ({ body }) =>
      json({
        api_version: 1,
        indexed_height: 100,
        addresses: asked(body).map((address) => ({ address, utxos: address === owner ? coins : [], truncated: false })),
      }),
  };
  routes["GET /v1/address/" + owner + "/utxos"] = ({ url }) => utxoPage(owner, coins, url);
  routes["POST /v1/address/history-range"] = ({ body }) => historyRange(body);
  if (options.registered !== undefined) {
    routes["POST /v1/keys/registered"] = ({ body }) =>
      json({
        api_version: 1,
        admission_anchor: { height: 100, cut_id: "a".repeat(96), work_ref: "b".repeat(96), state_root: "c".repeat(96) },
        registrations: asked(body).map((address) => ({ address, usable_at_admission_anchor: options.registered === true })),
      });
  }
  return routes;
}

export async function accept(routes: Record<string, Handler>): Promise<void> {
  const wasm = await protocolBindings();
  const rules = wasm.validateManifest(JSON.stringify(manifest));
  routes["POST /v1/transactions"] = ({ body }) => {
    const wire = Uint8Array.from(Buffer.from((body as { wire_hex: string }).wire_hex, "hex"));
    const inspected = JSON.parse(wasm.inspectTransaction(wire, rules)) as { transaction_id: string };
    return json({ api_version: 1, transaction_id: inspected.transaction_id, lifecycle: "processing" });
  };
}

export const lost = () => {
  throw new TypeError("fetch failed");
};

export async function unconfirmedTransfer(wallet: Wallet) {
  const routes = node(wallet, { coins: [300_000_000n] });
  const client = new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0 });
  const request = { to: wallet.address(5), amount: parseTrai("1") };
  const { transactionId } = await wallet.prepare(client, request);
  routes["POST /v1/transactions"] = lost;
  routes[`GET /v1/transactions/${transactionId}/status`] = lost;
  await assert.rejects(wallet.send(client, request), { code: "unconfirmed" });
  const submitted: unknown[] = [];
  routes["POST /v1/transactions"] = ({ body }) => {
    submitted.push(body);
    return json({ api_version: 1, transaction_id: transactionId, lifecycle: "processing" });
  };
  const at = (height: number) => () => json({ ...nodeInfo(), finalized: { ...manifest.finalized, height } });
  const unknown = () => apiError(404, "not_found", "the transaction is unknown to this node");
  return { routes, client, transactionId, submitted, at, unknown };
}

export const conflict = (reason: string) =>
  json({ api_version: 1, code: "conflict", message: "refused", retry_after_millis: null, reason }, 409);

export const direct = (routes: Record<string, Handler>) => new TenraiClient({ fetch: routedFetch(routes).fetch, retries: 0, target: "node" });

/** A node whose `owner` holds `count` outputs, `perPage` to a page, behind a truncated batch read. */
export function crowded(wallet: Wallet, count: number, perPage: number) {
  const owner = wallet.address(0);
  const routes = node(wallet, { coins: [] });
  const askedAddresses=(body:unknown)=>(body as {addresses:string[]}).addresses;
  const others = (body: unknown) => (body as { addresses: string[] }).addresses.filter((address) => address !== owner);
  routes["POST /v1/address/balances"] = ({ body }) =>
    json({
      api_version: 1,
      indexed_height: 100,
      balances: [
        ...(askedAddresses(body).includes(owner)?[{ address: owner, balance: (BigInt(count) * 100_000_000n).toString(), utxos: count }]:[]),
        ...others(body).map((address) => ({ address, balance: "0", utxos: 0 })),
      ],
    });
  routes["POST /v1/address/utxos"] = ({ body }) =>
    json({
      api_version: 1,
      indexed_height: 100,
      addresses: [...(askedAddresses(body).includes(owner)?[{ address: owner, utxos: [], truncated: true }]:[]), ...others(body).map((address) => ({ address, utxos: [], truncated: false }))],
    });
  const record = (index: number) => ({
    outpoint: { transaction_id: index.toString(16).padStart(96, "0"), output_index: 0 },
    amount: "100000000",
    created_finalized_height: 10,
    source: "regular",
  });
  const state = { pages: 0 };
  routes[`GET /v1/address/${owner}/utxos`] = ({ url }) => {
    // Moving pages name the last outpoint they hold; record(index) has the transaction id index.
    const after = url.searchParams.get("after");
    const first = after === null ? Number(url.searchParams.get("cursor") ?? "0") : Number(BigInt("0x" + after.slice(0, 96))) + 1;
    const last = Math.min(count, first + Math.min(perPage, Number(url.searchParams.get("limit") ?? perPage)));
    state.pages += 1;
    return json({
      api_version: 1,
      network: "testnet",
      address: owner,
      anchor: { height: 100, cut_id: "a".repeat(96), state_root: "c".repeat(96) },
      utxos: Array.from({ length: last - first }, (_, offset) => record(first + offset)),
      next_cursor: last < count ? String(last) : null,
    });
  };
  routes[`GET /v1/address/${owner}/history`] = () =>
    json({ api_version: 1, address: owner, indexed_height: 100, history_from:0, events: [], next_cursor: null });
  return { routes, state };
}

/** A node whose outputs of the wallet's first address follow what is submitted; every submission is final at once. */
interface LedgerCoin {
  address: string;
  outpoint: { transaction_id: string; output_index: number };
  amount: string;
  created_finalized_height: number;
  source: "regular";
}
interface LedgerEvent { address: string; finalized_height: number; kind: "received" | "spent"; coin: LedgerCoin; transaction_id: string | null }

/** A node whose indexer holds every output of every address with the cut that made or spent it; `amounts` start at the first address. */
export async function mergingNode(wallet: Wallet, amounts: bigint[]) {
  const owner = wallet.address(0);
  const key = (point: { transaction_id: string; output_index: number }) => `${point.transaction_id}:${point.output_index}`;
  const ordered = (rows: LedgerCoin[]) => rows.sort((a, b) => a.outpoint.transaction_id.localeCompare(b.outpoint.transaction_id)
    || a.outpoint.output_index - b.outpoint.output_index);
  const ledger = new Map<string, LedgerCoin>(), events: LedgerEvent[] = [];
  // The ledger starts at the manifest's finalized cut, and every read reports the same current cut.
  let height = manifest.finalized.height;
  const add = (coin: LedgerCoin, transactionId: string | null) => {
    ledger.set(key(coin.outpoint), coin);
    events.push({ address: coin.address, finalized_height: coin.created_finalized_height, kind: "received", coin, transaction_id: transactionId });
  };
  amounts.forEach((amount, index) => add({ address: owner, outpoint: { transaction_id: String(index % 10).repeat(96), output_index: Math.floor(index / 10) },
    amount: amount.toString(), created_finalized_height: 10, source: "regular" }, null));
  const held = (address: string) => ordered([...ledger.values()].filter((coin) => coin.address === address));
  const balance = (address: string) => held(address).reduce((sum, coin) => sum + BigInt(coin.amount), 0n);
  const anchor = () => ({ height, cut_id: cut(height).cut_id, state_root: height.toString(16).padStart(96, "c") });
  // The owner's coins, as earlier tests read them.
  const state = { get coins() { return held(owner); }, sent: 0 };
  const routes = node(wallet, { coins: [] });
  const asked = (body: unknown) => (body as { addresses: string[] }).addresses;
  routes["GET /v1/node/info"] = () => json({ ...nodeInfo(), finalized: cut(height), address_index_height: height });
  routes["GET /v1/transactions/manifest"] = () => json({ ...manifest, finalized: cut(height) });
  routes["POST /v1/address/changes"] = ({ body }) => {
    const after = (body as { after_height: number }).after_height;
    const changes = asked(body).flatMap((address) => {
      const own = events.filter((event) => event.address === address && event.finalized_height > after);
      if (!own.length) return [];
      return [{ address, finalized_height: Math.max(...own.map((event) => event.finalized_height)),
        received: own.filter((event) => event.kind === "received" && ledger.has(key(event.coin.outpoint))).map((event) => event.coin),
        spent: own.filter((event) => event.kind === "spent").map((event) => event.coin.outpoint),
        balance: balance(address).toString(), utxos: held(address).length }];
    });
    return json({ api_version: 1, after_height: after, indexed_height: height, changes, resync: [] });
  };
  routes["POST /v1/address/balances"] = ({ body }) =>
    json({ api_version: 1, indexed_height: height,
      balances: asked(body).map((address) => ({ address, balance: balance(address).toString(), utxos: held(address).length })) });
  routes["POST /v1/address/utxos"] = ({ body }) =>
    json({ api_version: 1, indexed_height: height,
      addresses: asked(body).map((address) => ({ address, utxos: held(address).slice(0, 256), truncated: held(address).length > 256 })) });
  routes["POST /v1/address/history-range"] = ({ body }) => {
    const request = body as { at_height: number; addresses: { address: string; after_height: number }[] };
    // Within one address: by cut, received before spent, then by outpoint.
    const rank = (event: LedgerEvent) => [event.finalized_height, event.kind === "received" ? 0 : 1,
      event.coin.outpoint.transaction_id + event.coin.outpoint.output_index.toString(16).padStart(8, "0")] as const;
    const before = (a: LedgerEvent, b: LedgerEvent) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0);
    };
    const found = request.addresses.flatMap(({ address, after_height }) => events
      .filter((event) => event.address === address && event.finalized_height > after_height && event.finalized_height <= request.at_height)
      .sort(before)
      .map((event) => ({ address, finalized_height: event.finalized_height, kind: event.kind, outpoint: event.coin.outpoint,
        amount: event.coin.amount, source: event.coin.source, transaction_id: event.transaction_id })));
    return json({ api_version: 1, at_height: request.at_height, indexed_height: Math.max(height, request.at_height), history_from: 0,
      events: found, completed: request.addresses.map((row) => row.address), next_cursor: null });
  };
  // UTXO pages of any address: moving pages name the last outpoint they hold.
  const pages: Handler = ({ url }) => {
    const address = url.pathname.split("/")[3] ?? "", limit = Number(url.searchParams.get("limit") ?? "256");
    const after = url.searchParams.get("after"), offset = Number(url.searchParams.get("cursor") ?? "0");
    const rows = held(address).filter((coin) => after === null
      || coin.outpoint.transaction_id + coin.outpoint.output_index.toString(16).padStart(8, "0") > after);
    return json({ api_version: 1, network: manifest.network, address, anchor: anchor(), utxos: rows.slice(offset, offset + limit),
      next_cursor: offset + limit < rows.length ? String(offset + limit) : null });
  };
  const wasm = await protocolBindings();
  const rules = wasm.validateManifest(JSON.stringify(manifest));
  routes["POST /v1/transactions"] = ({ body }) => {
    const wire = Uint8Array.from(Buffer.from((body as { wire_hex: string }).wire_hex, "hex"));
    const view = JSON.parse(wasm.inspectTransaction(wire, rules)) as {
      transaction_id: string;
      body: { inputs: { transaction_id: string; output_index: number }[]; outputs: { address: string; amount: string }[] };
    };
    height += 1;
    for (const input of view.body.inputs) {
      const coin = ledger.get(key({ transaction_id: input.transaction_id, output_index: Number(input.output_index) }));
      if (!coin) continue;
      ledger.delete(key(coin.outpoint));
      events.push({ address: coin.address, finalized_height: height, kind: "spent", coin, transaction_id: view.transaction_id });
    }
    view.body.outputs.forEach((output, index) => add({ address: output.address, outpoint: { transaction_id: view.transaction_id, output_index: index },
      amount: output.amount, created_finalized_height: height, source: "regular" }, view.transaction_id));
    state.sent += 1;
    const at = height;
    routes[`GET /v1/transactions/${view.transaction_id}/status`] = () =>
      json({
        api_version: 1,
        transaction_id: view.transaction_id,
        lifecycle: "finalized",
        observed_work: { block_id: view.transaction_id },
        registered_cut: cut(at),
        finalized_cut: cut(at),
        failure: null,
      });
    return json({ api_version: 1, transaction_id: view.transaction_id, lifecycle: "processing" });
  };
  const lookup = new Proxy(routes, {
    get: (target, name) => typeof name === "string" && /^GET \/v1\/address\/[^/]+\/utxos$/.test(name) ? pages : target[name as string],
  });
  return { routes: lookup, state };
}

export function validatorView(
  owner: string,
  validatorId: string,
  options: {
    exitRequested?: boolean;
    consensusPublicKey?: string;
    ownerNonce?: number;
    commissionBps?: number;
    pendingCommission?: { bps: number; activate_after_epoch: number; activate_after_height: number } | null;
    overlayEndpointHex?: string;
    pendingEndpoint?: { overlay_endpoint_hex: string; activate_after_epoch: number; activate_after_height: number } | null;
    lastHeartbeatEpoch?: number;
    consensusKeyVersion?: number;
    pendingKeyActivationEpoch?: number | null;
  } = {},
) {
  const exiting = options.exitRequested ?? false;
  return {
    validator_id: validatorId,
    owner_address: owner,
    owner_nonce: options.ownerNonce ?? 0,
    state: exiting ? "exit_requested" : "eligible",
    exit_request_height: exiting ? 100 : null,
    is_active: !exiting,
    inactive_reasons: exiting ? ["exit_requested"] : [],
    self_bond_position_id: "cd".repeat(48),
    position_capacity: 256,
    live_positions: 1,
    available_position_slots: 255,
    accepting_delegations: !exiting,
    consensus_key_version: options.consensusKeyVersion ?? 0,
    consensus_public_key: options.consensusPublicKey ?? "00".repeat(1952),
    overlay_endpoint_hex: options.overlayEndpointHex ?? overlayEndpointHex(0),
    pending_endpoint: options.pendingEndpoint ?? null,
    commission_bps: options.commissionBps ?? 100,
    pending_commission: options.pendingCommission ?? null,
    last_heartbeat_epoch: options.lastHeartbeatEpoch ?? 0,
    last_attendance_epoch: null,
    jailed_until_epoch: null,
    activation_epoch: 0,
    activation_height: 0,
    penalty_generation: 0,
    pending_key_activation_epoch: options.pendingKeyActivationEpoch ?? null,
  };
}

/** A validator that takes delegations until `exiting` says otherwise, behind the network's minimum stake. */
export function validatorRoutes(routes: Record<string, Handler>, owner: string, validatorId: string, exiting = () => false): void {
  routes["GET /v1/staking/validators"] = () =>
    json({
      api_version: 1,
      finalized_height: 100,
      total_bonded: "0",
      minimum_delegation: "50000000",
      minimum_self_bond: "100000000",
      validator_capacity: 256,
      available_validator_slots: 255,
      position_capacity: 65_536,
      live_positions: 1,
      available_position_slots: 65_535,
      validators: [],
      next_cursor: null,
    });
  routes[`GET /v1/staking/validators/${validatorId}`] = () =>
    json({
      api_version: 1,
      finalized_height: 100,
      validator: validatorView(owner, validatorId, { exitRequested: exiting() }),
      self_bond: null,
    });
}

export function overlayEndpointHex(marker: number): string {
  const byte = marker.toString(16).padStart(2, "0");
  return `20${byte.repeat(32)}220020${byte.repeat(32)}0100c63364${byte}106800`;
}

export async function operatorNode(
  wallet: Wallet,
  validatorId: string,
  options: Parameters<typeof validatorView>[2] = {},
): Promise<{ client: TenraiClient; routes: Record<string, Handler> }> {
  const routes = node(wallet, { coins: [300_000_000n, 200_000_000n] });
  await accept(routes);
  validatorRoutes(routes, wallet.address(0), validatorId);
  routes[`GET /v1/staking/validators/${validatorId}`] = () =>
    json({ api_version: 1, finalized_height: 100, validator: validatorView(wallet.address(0), validatorId, options), self_bond: null });
  routes["GET /v1/chain/epoch"] = () =>
    json({
      api_version: 1,
      finalized_height: 100,
      epoch: 1,
      cuts_per_epoch: 100,
      first_height: 1,
      last_height: 100,
      cuts_remaining: 1,
      estimated_millis_remaining: 1,
      validator_set_id: "ef".repeat(48),
      active_validators: 1,
      bonded: "0",
    });
  return { client: direct(routes), routes };
}

/** A node where `used` addresses hold one output each; `asked` collects every address it was asked about. */
export function scanNode(used: string[]) {
  const asked = new Set<string>();
  const list = (body: unknown) => {
    const addresses = (body as { addresses: string[] }).addresses;
    for (const address of addresses) asked.add(address);
    return addresses;
  };
  // An address added to `used` later receives its coin in a cut of its own, which every read reports.
  const joined = new Map<string, number>(used.map((address) => [address, 10]));
  let height = 100;
  const sync = () => { for (const address of used) if (!joined.has(address)) joined.set(address, ++height); };
  const coin = (address: string) => ({ outpoint: { transaction_id: (used.indexOf(address) + 1).toString(16).padStart(96, "a"), output_index: 0 },
    amount: "1000", created_finalized_height: joined.get(address) ?? 0, source: "regular" as const });
  const routes: Record<string, Handler> = {
    "POST /v1/address/changes": ({ body }) => {
      sync();
      const after = (body as { after_height: number }).after_height;
      const changes = list(body).filter((address) => (joined.get(address) ?? 0) > after).map((address) => ({
        address, finalized_height: joined.get(address)!, received: [coin(address)], spent: [], balance: "1000", utxos: 1 }));
      return json({ api_version: 1, after_height: after, indexed_height: height, changes, resync: [] });
    },
    "POST /v1/address/balances": ({ body }) => {
      sync();
      return json({
        api_version: 1,
        indexed_height: height,
        balances: list(body).map((address) => ({ address, balance: joined.has(address) ? "1000" : "0", utxos: joined.has(address) ? 1 : 0 })),
      });
    },
    "GET /v1/node/info": () => { sync(); return json({ ...nodeInfo(), address_index_height: height }); },
    "POST /v1/address/history-range": ({ body }) => {
      sync();
      const request = body as { at_height: number; addresses: { address: string; after_height: number }[] };
      const events = request.addresses.flatMap(({ address, after_height }) => {
        const at = joined.get(address);
        if (at === undefined || at <= after_height || at > request.at_height) return [];
        const row = coin(address);
        return [{ address, finalized_height: at, kind: "received", outpoint: row.outpoint, amount: row.amount, source: row.source,
          transaction_id: row.outpoint.transaction_id }];
      });
      return json({ api_version: 1, at_height: request.at_height, indexed_height: Math.max(height, request.at_height), history_from: 0,
        events, completed: request.addresses.map((row) => row.address), next_cursor: null });
    },
  };
  const utxos: Handler = ({ url }) => {
    sync();
    const owner = url.pathname.split("/")[3] ?? "";
    return utxoPage(owner, joined.has(owner) ? [coin(owner)] : [], url, height);
  };
  // Every address the scan reaches may own one coin, so the UTXO pages of all of them answer.
  const lookup = new Proxy(routes, {
    get: (target, key) => typeof key === "string" && /^GET \/v1\/address\/[^/]+\/utxos$/.test(key) ? utxos : target[key as string],
  });
  return { routes: lookup, asked };
}
