import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Wallet, isValidAddress } from "../src/wallet/index.ts";
import { checkBinary } from "../src/wallet/runtime.ts";
import { isSafeText, payloadText } from "../src/wallet/payload.ts";
import { json } from "./support/fetch.ts";
import { MNEMONIC, vectors } from "./support/wallet.ts";

test("addresses and fingerprints match the Rust wallet's derivation vectors", async () => {
  for (const vector of vectors.cases) {
    const wallet = await Wallet.fromMnemonic(vector.mnemonic, { publicCoinStore:testPersistentPublicCoins,
      network: "development",
      passphrase: vector.passphrase,
      account: vector.account,
    });
    assert.equal(wallet.address(vector.index, vector.branch === 0 ? "receive" : "change"), vector.address_development, vector.name);
    assert.equal(wallet.fingerprint, vector.fingerprint, vector.name);
    wallet.close();
  }
});

test("only the reviewed protocol binary is loaded", async () => {
  const wasm = new Uint8Array(readFileSync(new URL("../wasm/tenrai_wasm_bg.wasm", import.meta.url)));
  const release = JSON.parse(readFileSync(new URL("../wasm/release.json", import.meta.url), "utf8")) as {
    assets: { wasm: { sha256: string } };
  };
  assert.equal(createHash("sha256").update(wasm).digest("hex"), release.assets.wasm.sha256);
  await checkBinary(wasm);
  await assert.rejects(checkBinary(wasm.map((byte, index) => (index === 100 ? byte ^ 1 : byte))), /does not match/);
});

test("recovery phrases must have 24 valid words", async () => {
  await assert.rejects(Wallet.fromMnemonic("abandon ".repeat(11) + "about", { publicCoinStore:testPersistentPublicCoins, network: "testnet" }), { code: "invalid" });
  await assert.rejects(Wallet.fromMnemonic("abandon ".repeat(24).trim(), { publicCoinStore:testPersistentPublicCoins, network: "testnet" }), { code: "invalid" });
  await assert.rejects(Wallet.fromMnemonic(undefined as unknown as string, { publicCoinStore:testPersistentPublicCoins, network: "testnet" }), { code: "invalid" });
});

test("addresses are checked by the protocol rules", async () => {
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const address = wallet.address(0);
  const typo = address.slice(0, -1) + (address.endsWith("q") ? "p" : "q");
  assert.equal(await isValidAddress(address, "testnet"), true);
  assert.equal(await isValidAddress(address, "testnet100"), true);
  assert.equal(await isValidAddress(address, "mainnet"), false);
  for (const text of [address.toUpperCase(), typo, ` ${address}`, ""]) {
    assert.equal(await isValidAddress(text, "testnet"), false, text);
  }
  wallet.close();
});

test("a closed wallet refuses to sign", async () => {
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  await wallet.close();
  assert.throws(() => wallet.address(0), { code: "invalid" });
});

test("payload text must be safe to display", () => {
  assert.equal(isSafeText("invoice 42 \u2713"), true);
  assert.equal(isSafeText("emoji \u2764\ufe0f"), true);
  for (const text of ["bidi \u202e", "zero\u200bwidth", "bell \u0007", "private \ue000", "a" + "\u0301".repeat(8)]) {
    assert.equal(isSafeText(text), false, JSON.stringify(text));
  }
});

test("a received payload reads as text only when it is UTF-8 and safe to display", () => {
  const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");
  assert.equal(payloadText(hex("invoice 42 \u2713")), "invoice 42 \u2713");
  assert.equal(payloadText(new TextEncoder().encode("order 7")), "order 7");
  for (const payload of [hex("bidi \u202e"), "c328", "ff00", "abc", "zz", "", null, undefined]) {
    assert.equal(payloadText(payload), null, JSON.stringify(payload));
  }
});
