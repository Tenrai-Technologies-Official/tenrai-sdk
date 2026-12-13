import { managedWallet } from "./support/managed-wallet.ts";
import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTrai } from "../src/index.ts";
import { DEFAULT_VALIDATOR_ROTATION_KEY_INDEX, Wallet } from "../src/wallet/index.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";
import { json } from "./support/fetch.ts";
import { MNEMONIC, accept, direct, manifest, node, operatorNode, overlayEndpointHex, validatorRoutes } from "./support/wallet.ts";

test("bond locks the amount with a validator and its owner signs it", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n, 200_000_000n] });
  await accept(routes);
  const client = direct(routes);
  const { wallet: stranger } = await Wallet.generate({ publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const validatorId = "ab".repeat(48);
  let exiting = false;
  validatorRoutes(routes, wallet.address(0), validatorId, () => exiting);
  await assert.rejects(wallet.bond(client, { validatorId: "nope", amount: 1n }), { code: "invalid" });
  await assert.rejects(wallet.bond(client, { validatorId, amount: parseTrai("0.4") }), {
    code: "invalid",
    message: "the stake is below the minimum of 0.5 TRAI",
  });
  await assert.rejects(wallet.bond(client, { validatorId, amount: parseTrai("1"), owner: stranger.address(0) }), { code: "invalid" });
  const bonded = await wallet.bond(client, { validatorId, amount: parseTrai("1") });
  assert.equal(bonded.amount, parseTrai("1"));
  assert.equal(bonded.amount + bonded.fee + bonded.change, 300_000_000n, "a managed inventory spends its largest coin first");
  exiting = true;
  await assert.rejects(wallet.bond(client, { validatorId, amount: parseTrai("1") }), {
    code: "rejected",
    message: "this validator is not accepting delegations",
  });
  stranger.close();
  wallet.close();
});

test("a bond that eight inputs would make too large asks for compounding first", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: Array.from({ length: 8 }, () => parseTrai("140.625")) });
  await accept(routes);
  const validatorId = "ab".repeat(48);
  validatorRoutes(routes, wallet.address(0), validatorId);
  await assert.rejects(wallet.bond(direct(routes), { validatorId, amount: parseTrai("1000") }), { code: "compound-needed" });
  wallet.close();
});

test("unbond and withdraw follow the position's state and nonce", async () => {
  const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const routes = node(wallet, { coins: [300_000_000n, 200_000_000n] });
  await accept(routes);
  const positionId = "cd".repeat(48);
  let state = "bonded";
  let kind = "delegated";
  const position = () => ({
    position_id: positionId,
    validator_id: "ab".repeat(48),
    owner_address: wallet.address(0),
    reward_address: wallet.address(0),
    principal: "100000000",
    position_nonce: 3,
    kind,
    state,
    future_rewards_eligible: state === "bonded",
    exit_request_height: null,
    withdrawable_after_height: null,
    cuts_until_withdrawable: null,
    estimated_millis_until_withdrawable: null,
  });
  routes[`GET /v1/staking/positions/${positionId}`] = () => json({ api_version: 1, finalized_height: 100, position: position() });
  routes["POST /v1/staking/positions"] = ({ body }) =>
    json({
      api_version: 1,
      finalized_height: 100,
      positions: (body as { addresses: string[] }).addresses.includes(wallet.address(0)) ? [position()] : [],
      next_cursor: null,
    });
  const client = direct(routes);
  const ownPositions = routes["POST /v1/staking/positions"];
  routes["POST /v1/staking/positions"] = () => json({
    api_version: 1, finalized_height: 100, next_cursor: null,
    positions: [{ ...position(), owner_address: wallet.address(999), position_id: "ef".repeat(48) }, position()],
  });
  assert.deepEqual((await wallet.positions(client)).map((entry) => entry.position_id), [positionId]);
  routes["POST /v1/staking/positions"] = ownPositions;
  await assert.rejects(wallet.withdraw(client, { positionId }), { code: "invalid" });
  kind = "self_bond";
  await assert.rejects(wallet.unbond(client, { positionId }), /validator exit/);
  kind = "delegated";
  state = "exit_requested";
  await assert.rejects(wallet.unbond(client, { positionId }), /already unbonding/);
  state = "bonded";
  const unbonding = await wallet.unbond(client, { positionId });
  assert.equal(unbonding.amount, 0n);
  state = "withdrawable";
  kind = "self_bond";
  const withdrawn = await wallet.withdraw(client, { positionId });
  assert.equal(withdrawn.amount, 100_000_000n);
  assert.equal(withdrawn.change + withdrawn.fee, 300_000_000n, "the unbond spent the larger coin, the withdrawal the other and the principal");
  wallet.close();
});

test("validator operator transactions use the native authorization profiles", async () => {
  const validatorId = "ab".repeat(48);

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const { client } = await operatorNode(wallet, validatorId);
    await assert.rejects(
      wallet.registerValidator(client, { selfBond: parseTrai("1"), overlayEndpointHex: overlayEndpointHex(1), commissionBps: 1 }),
      { code: "invalid" },
    );
    const sent = await wallet.registerValidator(client, { selfBond: parseTrai("1"), overlayEndpointHex: overlayEndpointHex(1) });
    assert.equal(sent.amount, parseTrai("1"));
    wallet.close();
  }

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const { client } = await operatorNode(wallet, validatorId);
    assert.equal((await wallet.exitValidator(client, { validatorId })).amount, 0n);
    wallet.close();
  }

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const activeKey = Buffer.from(wallet.validatorConsensusPublicKey(DEFAULT_VALIDATOR_ROTATION_KEY_INDEX)).toString("hex");
    const { client, routes } = await operatorNode(wallet, validatorId, { consensusPublicKey: activeKey, consensusKeyVersion: 1 });
    const wasm = await protocolBindings();
    const rules = wasm.validateManifest(JSON.stringify(manifest));
    let replacementKey: string | undefined;
    routes["POST /v1/transactions"] = ({ body }) => {
      const wire = Uint8Array.from(Buffer.from((body as { wire_hex: string }).wire_hex, "hex"));
      const view = JSON.parse(wasm.inspectTransaction(wire, rules)) as {
        transaction_id: string;
        body: { operation: { type: string; data: { new_consensus_public_key: string } } | null };
      };
      assert.equal(view.body.operation?.type, "rotate");
      replacementKey = view.body.operation?.data.new_consensus_public_key;
      return json({ api_version: 1, transaction_id: view.transaction_id, lifecycle: "processing" });
    };
    assert.equal((await wallet.rotateValidator(client, { validatorId, overlayEndpointHex: overlayEndpointHex(2) })).amount, 0n);
    assert.notEqual(replacementKey, activeKey);
    await assert.rejects(
      wallet.rotateValidator(client, {
        validatorId,
        overlayEndpointHex: overlayEndpointHex(2),
        consensusKeyIndex: DEFAULT_VALIDATOR_ROTATION_KEY_INDEX,
      }),
      { code: "invalid" },
    );
    wallet.close();
  }

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const activeKey = Buffer.from(wallet.validatorConsensusPublicKey(DEFAULT_VALIDATOR_ROTATION_KEY_INDEX)).toString("hex");
    const { client, routes } = await operatorNode(wallet, validatorId, { consensusPublicKey: activeKey, consensusKeyVersion: 1 });
    const wasm = await protocolBindings();
    const rules = wasm.validateManifest(JSON.stringify(manifest));
    routes["POST /v1/transactions"] = ({ body }) => {
      const wire = Uint8Array.from(Buffer.from((body as { wire_hex: string }).wire_hex, "hex"));
      const view = JSON.parse(wasm.inspectTransaction(wire, rules)) as {
        transaction_id: string;
        body: {
          operation:
            | {
                type: string;
                data: {
                  consensus_public_key: string;
                  expected_consensus_key_version: number;
                  overlay_endpoint_hex: string;
                };
              }
            | null;
        };
      };
      assert.equal(view.body.operation?.type, "endpoint");
      assert.equal(view.body.operation?.data.consensus_public_key, activeKey);
      assert.equal(view.body.operation?.data.expected_consensus_key_version, 1);
      assert.equal(view.body.operation?.data.overlay_endpoint_hex, overlayEndpointHex(3));
      return json({ api_version: 1, transaction_id: view.transaction_id, lifecycle: "processing" });
    };
    assert.equal((await wallet.updateValidatorEndpoint(client, { validatorId, overlayEndpointHex: overlayEndpointHex(3) })).amount, 0n);
    wallet.close();
  }

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const { client } = await operatorNode(wallet, validatorId);
    assert.equal((await wallet.scheduleValidatorCommission(client, { validatorId, commissionBps: 200 })).amount, 0n);
    wallet.close();
  }

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const positionId = "cd".repeat(48);
    const { client, routes } = await operatorNode(wallet, validatorId);
    const position = {
      position_id: positionId,
      validator_id: validatorId,
      owner_address: wallet.address(0),
      reward_address: wallet.address(1),
      principal: "100000000",
      position_nonce: 3,
      kind: "delegated",
      state: "bonded",
      future_rewards_eligible: true,
      exit_request_height: null,
      withdrawable_after_height: null,
      cuts_until_withdrawable: null,
      estimated_millis_until_withdrawable: null,
    };
    routes[`GET /v1/staking/positions/${positionId}`] = () =>
      json({ api_version: 1, finalized_height: 100, position });
    assert.equal((await wallet.setStakeRewardAddress(client, { positionId, rewardAddress: wallet.address(2) })).amount, 0n);
    wallet.close();
  }

  {
    const wallet = await managedWallet(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
    const consensusPublicKey = Buffer.from(wallet.validatorConsensusPublicKey(DEFAULT_VALIDATOR_ROTATION_KEY_INDEX)).toString("hex");
    const { client } = await operatorNode(wallet, validatorId, { consensusPublicKey, consensusKeyVersion: 1 });
    assert.equal((await wallet.heartbeatValidator(client, { validatorId })).amount, 0n);
    wallet.close();
  }
});
