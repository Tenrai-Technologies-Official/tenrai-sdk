import assert from "node:assert/strict";
import { Wallet } from "../../src/wallet/wallet.ts";
import { protocolBindings } from "../../src/wallet/runtime.ts";
import { durableCapturedOptions } from "./durable-captured-wallet.ts";
import { testFinalityGuard, testPersistentPublicCoins } from "./persistent-public-inventory.ts";
import { capturedProofClient, capturedRecord, readCertifiedNativeCapture, type CertifiedPublicCase } from "./certified-native-capture.ts";
import { apiError, json } from "./fetch.ts";

/** The captured proofs of `entry` and a node that knows only its one real input, at the captured head. */
export function capturedPublicClient(entry: CertifiedPublicCase) {
  const fixture = capturedProofClient(entry), coin = entry.canonical_coins[0]!, owner = coin.address;
  const height = entry.verified_head.finalized.height;
  assert.equal(entry.canonical_coins.length, 1);
  const addresses = (body: unknown): string[] => {
    assert.ok(body && typeof body === "object" && "addresses" in body);
    assert.ok(Array.isArray(body.addresses) && body.addresses.every((value) => typeof value === "string"));
    return body.addresses as string[];
  };
  fixture.routes["POST /v1/address/balances"] = ({ body }) => json({ api_version: 1, indexed_height: height,
    balances: addresses(body).map((address) => ({ address, balance: address === owner ? coin.amount : "0", utxos: address === owner ? 1 : 0 })) });
  fixture.routes["POST /v1/address/changes"] = ({ body }) => json({ api_version: 1,
    after_height: (body as { after_height: number }).after_height, indexed_height: height, changes: [], resync: [] });
  fixture.routes["GET /v1/address/" + owner + "/utxos"] = () => json({ api_version: 1, network: "development", address: owner,
    anchor: entry.verified_head.finalized, utxos: [capturedRecord(coin)], next_cursor: null });
  fixture.routes["POST /v1/address/history-range"] = ({ body }) => {
    const range = body as { at_height: number; addresses: { address: string; after_height: number }[] };
    assert.equal(range.at_height, height);
    assert.ok(range.addresses.every((row) => row.after_height === height), "no historical deltas are manufactured by this single-head fixture");
    return json({ api_version: 1, at_height: height, indexed_height: height, history_from: 0,
      events: [], completed: range.addresses.map((row) => row.address), next_cursor: null });
  };
  fixture.routes["POST /v1/keys/registered"] = () => apiError(404, "not_found", "use real inline keys");
  fixture.routes["GET /v1/fees/estimate"] = () => apiError(404, "not_found", "explicit canonical minimum only");
  return fixture;
}

/** One real captured input and a strict physical journal reused by sequential wallet instances. */
export async function capturedPublicLifecycle(options: { managed?: boolean; afterPublicCommit?: () => void } = {}) {
  const capture = readCertifiedNativeCapture(), entry = capture.public_cases[0]!;
  const wasm = await protocolBindings(), coin = entry.canonical_coins[0]!;
  const durable = await durableCapturedOptions(entry.verified_head.chain_id, capture.genesis_manifest);
  const publicStore = durable.publicTransfers;
  assert.ok(publicStore);
  const write = publicStore.write.bind(publicStore);
  publicStore.write = async (sealed) => { await write(sealed); options.afterPublicCommit?.(); };
  const fixture = capturedPublicClient(entry), owner = coin.address;
  const amount = BigInt(coin.amount), peers = new Set<Wallet>();
  let current: Wallet | undefined;
  async function create(): Promise<Wallet> {
    const entropy = Uint8Array.from(Buffer.from(entry.wallet_entropy_hex, "hex"));
    try {
      const wallet = await Wallet.fromMnemonic(wasm.mnemonicFromEntropy(entropy), { network: "development",
        genesisManifest: capture.genesis_manifest, publicCoinStore: testPersistentPublicCoins, finalityStore: await testFinalityGuard(),
        ...(options.managed === false ? {} : { privateStore: async () => durable }) });
      assert.equal(wallet.address(), owner);
      return wallet;
    } finally { entropy.fill(0); }
  }
  async function open() { assert.equal(current, undefined); current = await create(); return current; }
  async function reopen() { await current?.close(); current = undefined; return open(); }
  async function close() {
    await current?.close(); current = undefined;
    for (const peer of peers) await peer.close();
    peers.clear();
  }
  return { ...fixture, entry, wasm, amount, coin, owner, open, reopen, close,
    async openPeer() { const peer = await create(); peers.add(peer); return peer; },
    async committedPublicBytes() { return publicStore.read(); },
    feePerMass: BigInt(entry.manifest.minimum_fee_per_mass) };
}
