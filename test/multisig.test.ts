import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { TransactionManifest } from "../src/index.ts";
import { MultisigSession, TenraiWalletError, Wallet } from "../src/wallet/index.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const manifest = fixture("manifest-testnet.json") as TransactionManifest;
const vectors = fixture("wallet-derivation-v1.json") as { cases: { mnemonic: string }[] };
const mnemonic = vectors.cases[0]?.mnemonic ?? "";

test("three wallets review, sign, combine, and complete one threshold package", async () => {
  const session = await MultisigSession.fromManifest(manifest);
  const first = await Wallet.fromMnemonic(mnemonic, { publicCoinStore:testPersistentPublicCoins, network: "testnet", account: 0 });
  const second = await Wallet.fromMnemonic(mnemonic, { publicCoinStore:testPersistentPublicCoins, network: "testnet", account: 1 });
  const third = await Wallet.fromMnemonic(mnemonic, { publicCoinStore:testPersistentPublicCoins, network: "testnet", account: 2 });
  try {
    const descriptor = session.createDescriptor(2, [
      third.multisigMemberPublicKey(),
      first.multisigMemberPublicKey(),
      second.multisigMemberPublicKey(),
    ]);
    const address = session.address(descriptor);
    const body = session.encodeBody({
      valid_from_height: String(manifest.finalized.height),
      valid_until_height: String(manifest.finalized.height + 100),
      inputs: [{ transaction_id: "ef".repeat(48), output_index: "0" }],
      outputs: [{ address: first.address(5), amount: "20000" }],
    });
    const unsigned = session.createPackage(descriptor, body, [50_000n]);
    const review = session.review(unsigned);

    assert.equal(review.descriptor.address, address);
    assert.equal(review.outputs[0]?.address, first.address(5));
    assert.equal(review.outputs[0]?.amount, 20_000n);
    assert.equal(review.witnessProfile, "threshold-ml-dsa-65-inline");
    assert.equal(review.complete, false);
    assert.throws(
      () => first.signMultisigPackage(session, unsigned, "00".repeat(48)),
      (error: unknown) => error instanceof TenraiWalletError && error.code === "rejected",
    );

    const firstPartial = first.signMultisigPackage(session, unsigned, review.templateDigest);
    const secondPartial = second.signMultisigPackage(session, unsigned, review.templateDigest);
    const complete = session.combine(firstPartial, secondPartial);
    assert.equal(session.review(complete).complete, true);

    const wire = session.complete(complete);
    const wasm = await protocolBindings();
    wasm.verifyTransaction(
      wire,
      JSON.stringify([{ address, amount: "50000" }]),
      undefined,
      wasm.validateManifest(JSON.stringify(manifest)),
    );
  } finally {
    first.close();
    second.close();
    third.close();
  }
});
