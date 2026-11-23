import { managedWallet } from "./support/managed-wallet.ts";
import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient, parseTrai } from "../src/index.ts";
import { encodeRecipientPayloads, recipientPayloads, TenraiWalletError } from "../src/wallet/index.ts";
import { compareCoins, fillCoins, selectCoins, type Coin } from "../src/wallet/plan.ts";
import { json, routedFetch } from "./support/fetch.ts";
import { direct, estimate, fixture, MNEMONIC, node, selection, vectors } from "./support/wallet.ts";

test("the balance comes from the node's documents", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { fetch } = routedFetch(node(wallet, { registered: false }));
  const client = new TenraiClient({ fetch, retries: 0 });

  const balance = await wallet.balance(client);
  assert.equal(balance.atoms, 500_000_000n);
  assert.equal(balance.outputs, 2);
  assert.deepEqual(balance.addresses.filter((entry) => entry.atoms > 0n).map((entry) => [entry.address, entry.atoms, entry.outputs]),
    [[wallet.address(0), 500_000_000n, 2]]);
  wallet.close();
});

test("recipient payloads match the Rust vectors", () => {
  const shared = fixture("recipient-payloads-v1.json") as {
    valid: { name: string; entries: { output: number; payload_hex: string }[]; payload_hex: string }[];
    invalid: { name: string; payload_hex: string }[];
  };
  const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
  for (const vector of shared.valid) {
    const encoded = encodeRecipientPayloads(vector.entries.map((entry) => ({ output: entry.output, payload: bytes(entry.payload_hex) })));
    assert.equal(Buffer.from(encoded).toString("hex"), vector.payload_hex, vector.name);
    const read = recipientPayloads(vector.payload_hex)?.map(({ output, payloadHex }) => ({ output, payload_hex: payloadHex }));
    assert.deepEqual(read, vector.entries, vector.name);
  }
  for (const vector of shared.invalid) {
    assert.equal(recipientPayloads(vector.payload_hex), null, vector.name);
  }
  assert.equal(recipientPayloads("005452500100000452656e74")?.[0]?.text, "Rent");
});

test("a payload goes with each payment or with the whole transfer, within its limit", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const client = new TenraiClient({ fetch: routedFetch(node(wallet, { coins: [300_000_000n] })).fetch, retries: 0 });
  const payments = [
    { to: wallet.address(5), amount: parseTrai("1"), payload: "Rent" },
    { to: wallet.address(6), amount: parseTrai("0.5") },
  ];
  await assert.rejects(wallet.prepare(client, { payments, payload: "for all" }), { code: "invalid", message: /not both/ });
  const long = [{ to: wallet.address(5), amount: 1n, payload: "x".repeat(1_020) }];
  await assert.rejects(wallet.prepare(client, { payments: long }), { code: "invalid", message: /1028 bytes with their headers/ });
  wallet.close();
});

/** The most `coins` let one transfer send, read by a wallet of its own so that no cached inventory carries over. */
async function maxSendableFrom(coins: bigint[], request: { payload?: string } = {}): Promise<bigint> {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  try {
    const client = new TenraiClient({ fetch: routedFetch(node(wallet, { coins })).fetch, retries: 0 });
    return await wallet.maxSendable(client, { to: wallet.address(5), ...request });
  } finally { await wallet.close(); }
}

test("the most a transfer can send counts what pays for itself, at most eight inputs, and a payload makes it less", async () => {
  const most = await maxSendableFrom([300_000_000n, 100_000_000n]);
  assert.ok(most > 399_000_000n && most < 400_000_000n, String(most));
  assert.ok((await maxSendableFrom([300_000_000n, 100_000_000n], { payload: "x".repeat(500) })) < most);
  assert.equal(await maxSendableFrom([300_000_000n, 1_000n]), await maxSendableFrom([300_000_000n]), "an output worth less than its fee stays");
  const eight = await maxSendableFrom(Array.from({ length: 8 }, () => 100_000_000n));
  assert.equal(await maxSendableFrom(Array.from({ length: 9 }, () => 100_000_000n)), eight, "one transfer spends eight inputs at most");
  assert.ok(eight > 799_000_000n && eight < 800_000_000n, String(eight));
});

test("refusals carry a code the caller can act on", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const client = new TenraiClient({ fetch: routedFetch(node(wallet)).fetch, retries: 0 });
  const to = wallet.address(5);
  await assert.rejects(wallet.prepare(client, { to, amount: parseTrai("9") }), { code: "insufficient" });
  await assert.rejects(wallet.prepare(client, { to, amount: 1n, payload: "hidden\u202etext" }), { code: "invalid" });
  await assert.rejects(wallet.prepare(client, { to: "ttrai1notanaddress", amount: 1n }), TenraiWalletError);
  await assert.rejects(wallet.prepare(client, { to, amount: 0n }), { code: "invalid" });
  await assert.rejects(wallet.prepare(client, { to, amount: 1n, feePerMass: 100 as unknown as bigint }), { code: "invalid" });
  await assert.rejects(wallet.prepare(client, { to, amount: 1n, priority: "high" as "normal" }), { code: "invalid" });

  const expensive = { ...estimate, suggestions: estimate.suggestions.map((entry) => ({ ...entry, fee_per_mass: "100" })) };
  const pricey = new TenraiClient({ fetch: routedFetch(node(wallet, { estimate: expensive })).fetch, retries: 0 });
  await assert.rejects(wallet.prepare(pricey, { to, amount: 1n }), { code: "fee-ceiling" });

  const development = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "development" });
  await assert.rejects(development.prepare(client, { to, amount: 1n }), { code: "wrong-network" });
  development.close();
  wallet.close();
});

test("automatic fee estimates must match the validated transaction mass limit", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const inconsistent = { ...estimate, max_transaction_mass: estimate.max_transaction_mass - 1 };
  const client = new TenraiClient({ fetch: routedFetch(node(wallet, { estimate: inconsistent })).fetch, retries: 0 });

  await assert.rejects(wallet.prepare(client, { to: wallet.address(5), amount: 1n }), { code: "rejected" });
  wallet.close();
});

test("a transfer to several recipients refuses a repeated payment, a mixed request and too many outputs", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const client = direct(node(wallet, { coins: [300_000_000n] }));
  const first = { to: wallet.address(5), amount: parseTrai("1") };
  const payments = [first, { to: wallet.address(6), amount: parseTrai("0.5") }];
  await assert.rejects(wallet.prepare(client, { payments: [first, first] }), { code: "invalid" });
  await assert.rejects(wallet.prepare(client, { ...first, payments } as never), { code: "invalid" });
  const crowd = Array.from({ length: 8 }, (_, index) => ({ to: wallet.address(10 + index), amount: 1n }));
  await assert.rejects(wallet.prepare(client, { payments: crowd }), { code: "too-many-outputs" });
  wallet.close();
});

for (const vector of selection.cases) {
  test(`coin selection matches the Rust wallet: ${vector.name}`, () => {
    const coins: Coin[] = vector.coins.map((coin) => ({
      address: coin.address,
      transactionId: coin.transaction_id,
      outputIndex: coin.output_index,
      amount: BigInt(coin.amount),
    }));
    const registered = new Set(vector.registered);
    const select = () => {
      const chosen = selectCoins(coins, BigInt(vector.target), vector.limit, registered);
      if (!vector.fill) {
        return chosen;
      }
      const fees = { inline: BigInt(vector.fill.inline), referenced: BigInt(vector.fill.referenced) };
      return fillCoins(chosen, coins, vector.limit, registered, fees);
    };
    const { expected } = vector;
    if (expected.error) {
      assert.throws(
        select,
        (error) =>
          error instanceof TenraiWalletError &&
          error.code === expected.error &&
          (expected.available === undefined || error.details.available === BigInt(expected.available)),
      );
      return;
    }
    const chosen = select()
      .sort(compareCoins)
      .map((coin) => ({ transaction_id: coin.transactionId, output_index: coin.outputIndex }));
    assert.deepEqual(chosen, expected.selected);
  });
}
