import { managedWallet } from "./support/managed-wallet.ts";
import {hugePublicInventory,allInventoryOutputs,assertLargestInventory} from "./support/huge-public-inventory.ts";
import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { autoCompound } from "../src/wallet/index.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";
import { planMerge } from "../src/wallet/plan.ts";
import { ProtocolRules } from "../src/wallet/protocol.ts";
import { json, routedFetch } from "./support/fetch.ts";
import { MNEMONIC, accept, crowded, direct, manifest, mergingNode, node } from "./support/wallet.ts";

test("an address with many outputs is read in full however many bounded pages they fill",{timeout:1800000},async()=>{
  const f=await hugePublicInventory(9000);
  try{
    const balance=await f.wallet.balance(f.client);
    assert.equal(balance.atoms,900_000_000_000n);assert.equal(balance.outputs,9000);
    assertLargestInventory(await f.wallet.outputs(f.client),9000);
    const complete=await allInventoryOutputs(f);
    assert.equal(complete.outputs,9000);assert.equal(complete.atoms,900_000_000_000n);
    assert.equal(complete.pages,Math.ceil(9000/256));assert.equal(complete.maximumPageSize,256);
    assert.equal(f.state.basePages,Math.ceil(9000/256));assert.equal(f.state.baseRows,9000);
    assert.equal(f.state.cacheFactories,1);assert.equal(f.state.cacheCloses,0);
    assert.ok(f.state.maxBaseRows<=256&&f.state.maxRequested<=256&&f.state.maxOwners<=64);
    assert.equal(f.state.signingRequests,0);
    await assert.rejects(f.wallet.outputs(f.client,{limit:257}),/limit/);
    await assert.rejects(f.wallet.outputPage(f.client,{limit:257}),/limit/);
  }finally{await f.close();}
  assert.equal(f.state.cacheCloses,1);
});

test("an address beyond the old read limit keeps its complete balance and bounded paged inventory",{timeout:1800000},async()=>{
  const f=await hugePublicInventory(250000);
  try{
    const balance=await f.wallet.balance(f.client);
    assert.equal(balance.outputs,250000);assert.equal(balance.atoms,25_000_000_000_000n);
    assertLargestInventory(await f.wallet.outputs(f.client),250000);
    const complete=await allInventoryOutputs(f);
    assert.equal(complete.outputs,250000);assert.equal(complete.atoms,25_000_000_000_000n);
    assert.equal(complete.pages,Math.ceil(250000/256));assert.equal(complete.maximumPageSize,256);
    assert.equal(f.state.basePages,Math.ceil(250000/256));assert.equal(f.state.baseRows,250000);
    assert.equal(f.state.cacheFactories,1);assert.equal(f.state.cacheCloses,0);
    assert.ok(f.state.maxBaseRows<=256&&f.state.maxRequested<=256&&f.state.maxOwners<=64);
    assert.equal(f.state.signingRequests,0);
  }finally{await f.close();}
  assert.equal(f.state.cacheCloses,1);
});

test("a crowded address compounds into itself in rounds of eight inputs", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const owner = wallet.address(0);
  const { routes } = crowded(wallet, 250_000, 512);
  const wasm = await protocolBindings();
  const rules = wasm.validateManifest(JSON.stringify(manifest));
  const destinations: string[][] = [];
  routes["POST /v1/transactions"] = ({ body }) => {
    const wire = Uint8Array.from(Buffer.from((body as { wire_hex: string }).wire_hex, "hex"));
    const view = JSON.parse(wasm.inspectTransaction(wire, rules)) as { transaction_id: string; body: { outputs: { address: string }[] } };
    destinations.push(view.body.outputs.map((output) => output.address));
    return json({ api_version: 1, transaction_id: view.transaction_id, lifecycle: "processing" });
  };
  const merged = await wallet.compound(direct(routes));
  assert.equal(merged.length, 64);
  assert.ok(merged.every((step) => step.inputs === 8));
  assert.equal(destinations.length, 64);
  assert.ok(destinations.every((outputs) => outputs.length === 1 && outputs[0] === owner), "the inventory reads the whole address");
  wallet.close();
});

test("a managed payment from a crowded address spends its fewest largest inputs and leaves the small ones to compounding", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const small = Array.from({ length: 11 }, (_, index) => 10_000_000n + BigInt(index));
  const request = { to: wallet.address(5), amount: 100_000_000n };
  const transfer = await wallet.prepare(direct(node(wallet, { coins: [900_000_000n, ...small] })), request);
  assert.equal(transfer.inputs, 1);
  assert.equal(transfer.amount + transfer.fee + transfer.change, 900_000_000n);
  wallet.close();
});

test("mergeFor compounds first and waits until cuts finalized it; then the payment fits", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, state } = await mergingNode(wallet, Array.from({ length: 30 }, () => 10_000_000n));
  const client = direct(routes);
  const request = { to: wallet.address(5), amount: 250_000_000n };
  await assert.rejects(wallet.prepare(client, request), { code: "compound-needed" });

  const seen: { outputs: number; transfers: number; fee: bigint }[] = [];
  const merged = await wallet.mergeFor(client, request, {
    confirm: (merge) => {
      seen.push(merge);
      return true;
    },
  });
  assert.equal(seen.length, 1);
  assert.ok(merged.length > 0);
  assert.equal(seen[0]?.transfers, merged.length);
  assert.equal(seen[0]?.fee, merged.reduce((sum, transfer) => sum + transfer.fee, 0n));
  assert.equal(state.sent, merged.length);
  assert.ok(state.coins.length < 30);
  const transfer = await wallet.prepare(client, request);
  assert.ok(transfer.inputs <= 8);
  assert.deepEqual(await wallet.mergeFor(client, { to: wallet.address(5), amount: 1_000_000n }), [], "nothing to merge for what fits");
  wallet.close();
});

test("mergeFor sends nothing when the confirmation says no, and refuses what the outputs cannot cover", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, state } = await mergingNode(wallet, Array.from({ length: 30 }, () => 10_000_000n));
  const client = direct(routes);
  assert.deepEqual(await wallet.mergeFor(client, { to: wallet.address(5), amount: 250_000_000n }, { confirm: () => false }), []);
  assert.equal(state.sent, 0);
  await assert.rejects(wallet.mergeFor(client, { to: wallet.address(5), amount: 400_000_000n }), { code: "insufficient" });
  assert.equal(state.sent, 0);
  wallet.close();
});

test("mergeFor caps one compounding run and reports only the work it will send", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const { routes, state } = await mergingNode(wallet, Array.from({ length: 600 }, () => 10_000_000n));
  const client = direct(routes);
  const summaries: { outputs: number; transfers: number; fee: bigint }[] = [];
  const merged = await wallet.mergeFor(
    client,
    { to: wallet.address(5), amount: 5_200_000_000n },
    {
      confirm: (summary) => {
        summaries.push(summary);
        return true;
      },
    },
  );
  assert.equal(merged.length, 64);
  assert.equal(state.sent, 64);
  assert.deepEqual(summaries.map((summary) => summary.transfers), [64]);
  assert.equal(summaries[0]?.outputs, merged.reduce((count, transfer) => count + transfer.inputs, 0));
  assert.equal(summaries[0]?.fee, merged.reduce((total, transfer) => total + transfer.fee, 0n));
  wallet.close();
});

test("a bounded merge plan materializes only the current run", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const wasm = await protocolBindings();
  const protocol = new ProtocolRules(wasm, manifest);
  const owner = wallet.address(0);
  const coins = Array.from({ length: 80 }, (_, index) => ({
    address: owner,
    transactionId: (index + 1).toString(16).padStart(2, "0").repeat(48),
    outputIndex: 0,
    amount: 100_000n,
  }));
  const merge = planMerge(
    protocol,
    {
      coins,
      changeAddress: wallet.address(1),
      feePerMass: 2n,
      validFrom: BigInt(manifest.finalized.height),
      validUntil: BigInt(manifest.finalized.height) + 1_800n,
      referenced: new Set(),
    },
    6_000_000n,
    (address) => address,
    2,
  );
  assert.equal(merge.steps.length, 2);
  assert.equal(merge.transfers, 2);
  assert.equal(merge.fee, merge.steps.reduce((total, step) => total + step.plan.fee, 0n));
  wallet.close();
});

test("a bounded merge defers other crowded addresses instead of calling them insufficient", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const wasm = await protocolBindings();
  const protocol = new ProtocolRules(wasm, manifest);
  const coins = Array.from({ length: 80 * 9 }, (_, index) => ({
    address: wallet.address(Math.floor(index / 9)),
    transactionId: (index + 1).toString(16).padStart(4, "0").repeat(24),
    outputIndex: 0,
    amount: 100_000n,
  }));
  const merge = planMerge(
    protocol,
    {
      coins,
      changeAddress: wallet.address(81),
      feePerMass: 2n,
      validFrom: BigInt(manifest.finalized.height),
      validUntil: BigInt(manifest.finalized.height) + 1_800n,
      referenced: new Set(),
    },
    6_000_000n,
    (address) => address,
    2,
  );
  assert.equal(merge.steps.length, 2);
  assert.equal(merge.transfers, 2);
  assert.ok(merge.steps.every((step) => step.plan.inputs.length > 1));
  wallet.close();
});

test("compound merges the outputs a transfer could not carry", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: Array.from({ length: 9 }, () => 10_000_000n) });
  await accept(routes);
  const client = direct(routes);
  await assert.rejects(wallet.prepare(client, { to: wallet.address(5), amount: 85_000_000n }), { code: "compound-needed" });
  const merged = await wallet.compound(client);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.inputs, 8);
  wallet.close();
});

test("compound leaves addresses alone that hold no more outputs than the limit", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: Array.from({ length: 9 }, () => 10_000_000n) });
  await accept(routes);
  const client = direct(routes);
  assert.deepEqual(await wallet.compound(client, { above: 9 }), []);
  const merged = await wallet.compound(client, { above: 8 });
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.inputs, 8);
  await assert.rejects(wallet.compound(client, { above: 0 }), { code: "invalid" });
  wallet.close();
});

test("compound by amount gathers only what lies besides the largest output", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [500_000_000n, 10_000_000n, 10_000_000n] });
  await accept(routes);
  const client = direct(routes);
  assert.deepEqual(await wallet.compound(client, { atLeast: 30_000_000n }), []);
  const merged = await wallet.compound(client, { atLeast: 20_000_000n });
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.inputs, 3);
  await assert.rejects(wallet.compound(client, { atLeast: 0n }), { code: "invalid" });
  const single = node(wallet, { coins: [900_000_000n] });
  await accept(single);
  assert.deepEqual(await wallet.compound(direct(single), { atLeast: 1n }), []);
  wallet.close();
});

test("the balance counts the outputs and lists them largest first", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const client = new TenraiClient({ fetch: routedFetch(node(wallet, { coins: [100_000_000n, 300_000_000n] })).fetch, retries: 0 });
  const balance = await wallet.balance(client);
  assert.equal(balance.outputs, 2);
  assert.equal(balance.addresses[0]?.outputs, 2);
  const outputs = await wallet.outputs(client);
  assert.deepEqual(outputs.map((output) => output.amount), [300_000_000n, 100_000_000n]);
  assert.equal(outputs[0]?.address, wallet.address(0));
  assert.equal(outputs[0]?.height, 10);
  wallet.close();
});

test("autoCompound merges in the background until it is stopped", async () => {
  const calls: Array<number | undefined> = [];
  const sent: number[] = [];
  const errors: unknown[] = [];
  const wallet = {
    async compound(_client: unknown, options: { above?: number } = {}) {
      calls.push(options.above);
      return calls.length === 1 ? [{ inputs: 8 } as never] : [];
    },
  };
  const stop = autoCompound(wallet, {} as never, {
    above: 10,
    everyMillis: 5_000,
    onSent: (transfers) => sent.push(transfers.length),
    onError: (error) => errors.push(error),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop();
  assert.deepEqual(calls, [10]);
  assert.deepEqual(sent, [1]);
  assert.deepEqual(errors, []);
  assert.throws(() => autoCompound(wallet, {} as never, { above: 1 }), { code: "invalid" });
  assert.throws(() => autoCompound(wallet, {} as never, { above: 10, everyMillis: 100 }), { code: "invalid" });
  assert.throws(() => autoCompound(wallet, {} as never, {}), { code: "invalid" });
  assert.throws(() => autoCompound(wallet, {} as never, { atLeast: 0n }), { code: "invalid" });
  const byAmount: unknown[] = [];
  const amountWallet = {
    async compound(_client: unknown, options: unknown) {
      byAmount.push(options);
      return [];
    },
  };
  const halt = autoCompound(amountWallet, {} as never, { atLeast: 5n, everyMillis: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  halt();
  assert.deepEqual(byAmount, [{ atLeast: 5n }]);
});

test("compound goes in rounds of at most 64 transfers", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: Array.from({ length: 520 }, () => 10_000_000n), registered: true });
  await accept(routes);
  const client = direct(routes);
  const first = await wallet.compound(client);
  assert.equal(first.length, 64);
  assert.ok(first.every((step) => step.inputs === 8));
  const second = await wallet.compound(client);
  assert.equal(second.length, 1);
  assert.equal(second[0]?.inputs, 8);
  wallet.close();
});
