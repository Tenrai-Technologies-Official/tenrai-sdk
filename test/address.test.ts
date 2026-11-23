import {testPersistentPublicCoins} from "./support/persistent-public-inventory.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ADDRESS_WORD_LIST,
  addressVerificationWords,
  burnAddress,
  createAddressProofRequest,
  isBurnAddress,
  readAddressProofRequest,
  verifyAddressProof,
  type AddressProofDocument,
  type AddressProofRequest,
} from "../src/index.ts";
import { Wallet } from "../src/wallet/index.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const words = fixture("address-words-v1.json") as {
  word_list_sha256: string;
  cases: { name: string; address: string; network: string; indices: number[]; words: string }[];
};
const proofs = fixture("address-proof-v1.json") as {
  cases: { name: string; request: AddressProofRequest; proof: AddressProofDocument; now: number; result: string }[];
};
const MNEMONIC = fixture("wallet-derivation-v1.json").cases[0].mnemonic as string;

test("the word list is the one the Rust wallet pins", () => {
  assert.equal(ADDRESS_WORD_LIST.length, 2048);
  const text = `${ADDRESS_WORD_LIST.join("\n")}\n`;
  assert.equal(createHash("sha256").update(text).digest("hex"), words.word_list_sha256);
});

test("verification words match the shared vectors and the protocol WASM", async () => {
  const wasm = await protocolBindings();
  for (const vector of words.cases) {
    assert.deepEqual(addressVerificationWords(vector.address), vector.words.split(" "), vector.name);
    assert.equal(wasm.addressVerificationWords(vector.address), vector.words, vector.name);
  }
  const first = words.cases[0]?.address ?? "";
  for (const broken of [first.toUpperCase(), `${first.slice(0, -1)}q`, first.slice(1), "", "trai1"]) {
    assert.throws(() => addressVerificationWords(broken), TypeError, broken);
  }
});

test("proof verdicts match the shared vectors in TypeScript and WASM", async () => {
  const wasm = await protocolBindings();
  for (const vector of proofs.cases) {
    const verdict = verifyAddressProof(vector.proof, { request: vector.request, now: vector.now });
    assert.equal(verdict.result, vector.result, vector.name);
    assert.equal(verdict.valid, vector.result === "valid", vector.name);
    const native = JSON.parse(wasm.verifyAddressProof(JSON.stringify(vector.proof), JSON.stringify(vector.request), String(vector.now)));
    assert.equal(native.result, vector.result, vector.name);
  }
});

test("the burn address is the zero-commitment address of each network", async () => {
  const wasm = await protocolBindings();
  for (const network of ["mainnet", "testnet", "development"] as const) {
    const address = burnAddress(network);
    assert.equal(wasm.parseAddress(address, network), address);
    assert.equal(isBurnAddress(address), true);
  }
  assert.equal(burnAddress("testnet100"), burnAddress("testnet"));
  assert.equal(burnAddress("mainnet"), "trai1qyqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhhus7s");
  assert.equal(isBurnAddress("trai1qyqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhhus7x"), false);
});

test("documents are read strictly", () => {
  const vector = proofs.cases[0];
  assert.ok(vector);
  const now = vector.now;
  const changed = (patch: Record<string, unknown>) => verifyAddressProof({ ...vector.proof, ...patch } as AddressProofDocument, { now });
  assert.equal(changed({ extra: 1 }).result, "malformed");
  assert.equal(changed({ version: 2 }).result, "malformed");
  assert.equal(changed({ challenge: vector.proof.challenge.toUpperCase() }).result, "malformed");
  assert.equal(changed({ expires_at: 2 ** 53 }).result, "malformed");
  assert.equal(changed({ signature: vector.proof.signature.slice(2) }).result, "malformed");
  assert.equal(verifyAddressProof("not json", { now }).result, "malformed");
  assert.equal(verifyAddressProof(JSON.stringify(vector.proof), { now }).result, "valid");
  const other = { ...vector.request, challenge: "ab".repeat(32) };
  const verdict = verifyAddressProof(vector.proof, { request: other, now });
  assert.equal(verdict.result, "wrong-request");
  assert.deepEqual(verdict.verificationWords, addressVerificationWords(vector.proof.address));
  assert.deepEqual(readAddressProofRequest(JSON.stringify(vector.request)), vector.request);
  assert.throws(() => readAddressProofRequest({ ...vector.request, extra: 1 } as AddressProofRequest), TypeError);
  const threshold = words.cases.find((entry) => entry.name === "threshold-2-of-3")?.address ?? "";
  assert.throws(() => readAddressProofRequest({ ...vector.request, address: threshold }), /multisig/);
});

test("a wallet proves the addresses it derived, before the request expires", async () => {
  const wallet = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const address = wallet.address(3, "change");
  const request = createAddressProofRequest(address, { now: 1_800_000_000 });
  assert.equal(request.expires_at, 1_800_000_600);
  assert.match(request.challenge, /^[0-9a-f]{64}$/);
  const proof = await wallet.proveAddress(request, { now: 1_800_000_000 });
  assert.equal(verifyAddressProof(proof, { request, now: 1_800_000_000 }).result, "valid");
  assert.equal(verifyAddressProof(proof, { request, now: 1_800_000_601 }).result, "expired");
  const twin = await Wallet.fromMnemonic(MNEMONIC, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  const far = createAddressProofRequest(twin.address(500), { now: 1_800_000_000 });
  await assert.rejects(wallet.proveAddress(far, { now: 1_800_000_000 }), { code: "invalid" });
  assert.equal(verifyAddressProof(await twin.proveAddress(far, { now: 1_800_000_000 }), { request: far, now: 1 }).result, "valid");
  twin.close();
  await assert.rejects(wallet.proveAddress(request, { now: 1_800_000_600 }), /expired/);
  const stranger = await Wallet.fromMnemonic(fixture("wallet-derivation-v1.json").cases[5].mnemonic, { publicCoinStore:testPersistentPublicCoins, network: "testnet" });
  await assert.rejects(stranger.proveAddress(request, { now: 1_800_000_000 }), { code: "invalid" });
  assert.throws(() => createAddressProofRequest(address, { validFor: 0 }), RangeError);
  wallet.close();
  stranger.close();
});
