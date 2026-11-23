import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import type { TenraiClient } from "../src/client.ts";
import type { UtxoPage } from "../src/types/address.ts";
import type { OutPoint } from "../src/types/common.ts";
import type { FinalizedUtxoProofResponse } from "../src/types/mempool.ts";
import type { TransactionManifest } from "../src/types/transaction.ts";
import { NativeLockSession, type NativeLockBranch, type NativeLockRequest } from "../src/wallet/native-locks.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";
import {json} from "./support/fetch.ts";
import {readCertifiedNativeCapture,capturedNativeRequest,capturedNativeClient,capturedNativeWallet} from "./support/certified-native-capture.ts";

interface VectorCase {
  name: string;
  request: NativeLockRequest;
  descriptor_hex: string;
  address: string;
  lock_hex: string;
  outpoint: OutPoint;
  amount: string;
  created_finalized_height: number;
  proof_response: FinalizedUtxoProofResponse;
  keygen_seed_hex: string;
  public_key_hex: string;
  wallet_entropy_hex: string;
  spend: { branch: NativeLockBranch; preimage_hex: string; destination: string; expected_txid?: string; expected_message_hex?: string; rust_wire_hex: string; fee: string };
}

interface Fixture { format: 1; manifest: TransactionManifest; cases: VectorCase[] }
const fixture = JSON.parse(readFileSync(new URL("./fixtures/native-locks-v1.json", import.meta.url), "utf8")) as Fixture;
const bytes = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const context = new TextEncoder().encode("TRAI/UTXO/SPEND/1");

function transport(vector: VectorCase, proof: FinalizedUtxoProofResponse = vector.proof_response): TenraiClient {
  const page: UtxoPage = {
    api_version: 1, network: fixture.manifest.network, address: vector.address,
    anchor: fixture.manifest.finalized,
    utxos: [{ outpoint: vector.outpoint, amount: vector.amount, created_finalized_height: vector.created_finalized_height, source: "regular" }], next_cursor: null,
  };
  return {
    transactions: {
      manifest: async () => structuredClone(fixture.manifest),
      submit: async () => ({ api_version: 1, transaction_id: vector.spend.expected_txid, lifecycle: "processing" }),
    },
    address: { utxos: async () => structuredClone(page) },
    proofs: { utxos: async () => structuredClone(proof) },
  } as unknown as TenraiClient;
}

test("Rust native primitive vectors preserve bytes and independent ML-DSA signatures without claiming quorum finality", async () => {
  assert.equal(fixture.format, 1);
  assert.ok(fixture.cases.length > 0, "at least one real finalized native lock proof is required");
  const wasm = await protocolBindings();
  for (const vector of fixture.cases) {
    const session = await NativeLockSession.fromManifest(fixture.manifest);
    const descriptor = session.create(vector.request);
    assert.equal(descriptor.descriptor_hex, vector.descriptor_hex, vector.name);
    assert.equal(descriptor.address, vector.address, vector.name);
    assert.equal(descriptor.lock_hex, vector.lock_hex, vector.name);
    assert.deepEqual(session.inspect(vector.descriptor_hex), descriptor);
    const watched = await session.watch(transport(vector), descriptor.descriptor_hex);
    assert.equal(watched.length, 1);
    assert.deepEqual(watched[0]!.outpoint, vector.outpoint);
    wasm.verifyTransaction(bytes(vector.spend.rust_wire_hex), JSON.stringify([{ address: vector.address, amount: vector.amount }]), undefined, JSON.stringify(fixture.manifest));
    const keys = ml_dsa65.keygen(bytes(vector.keygen_seed_hex));
    try {
      assert.equal(hex(keys.publicKey), vector.public_key_hex, vector.name);
      const fundingPrevious = { address: wasm.addressFromPublicKey(keys.publicKey, fixture.manifest.network), amount: "2000000" };
      const fundingBody = wasm.encodeTransactionBody(JSON.stringify({
        valid_from_height: "101", valid_until_height: "1900",
        inputs: [{ transaction_id: "66".repeat(48), output_index: "0" }],
        outputs: [{ address: descriptor.address, amount: vector.amount }],
      }), JSON.stringify(fixture.manifest));
      const fundingMessage = wasm.spendMessage(fundingBody, "0", JSON.stringify(fundingPrevious), JSON.stringify(fixture.manifest));
      const fundingSignature = ml_dsa65.sign(fundingMessage, keys.secretKey, { context, extraEntropy: new Uint8Array(32) });
      const fundingWire = wasm.assembleTransaction(fundingBody, wasm.encodeWitness(keys.publicKey, fundingSignature), JSON.stringify(fixture.manifest));
      wasm.verifyTransaction(fundingWire, JSON.stringify([fundingPrevious]), undefined, JSON.stringify(fixture.manifest));
      const fundingView = JSON.parse(wasm.inspectTransaction(fundingWire, JSON.stringify(fixture.manifest))) as { body: { outputs: { address: string; lock: string }[] } };
      assert.equal(fundingView.body.outputs[0]!.address, descriptor.address);
      assert.equal(fundingView.body.outputs[0]!.lock, descriptor.lock_hex);
      // These legacy vectors prove primitive wire/signature compatibility, not a quorum certificate.
      const original = JSON.parse(wasm.inspectTransaction(bytes(vector.spend.rust_wire_hex), JSON.stringify(fixture.manifest))) as {
        body: { valid_from_height: string; valid_until_height: string; inputs: { transaction_id: string; output_index: string }[];
          outputs: { address: string; amount: string }[]; payload_hex?: string };
      };
      const body = wasm.encodeTransactionBody(JSON.stringify({
        valid_from_height: original.body.valid_from_height, valid_until_height: original.body.valid_until_height,
        inputs: original.body.inputs, outputs: original.body.outputs.map(({ address, amount }) => ({ address, amount })),
        ...(original.body.payload_hex === undefined ? {} : { payload_hex: original.body.payload_hex }),
      }), JSON.stringify(fixture.manifest));
      const message = wasm.nativeLockSigningMessage(body, "0", JSON.stringify({ address: vector.address, amount: vector.amount }),
        vector.descriptor_hex, vector.spend.branch, vector.spend.preimage_hex, JSON.stringify(fixture.manifest));
      if (vector.spend.expected_message_hex !== undefined) assert.equal(hex(message), vector.spend.expected_message_hex, vector.name);
      const signature = ml_dsa65.sign(message, keys.secretKey, { context, extraEntropy: new Uint8Array(32) });
      const wire = wasm.assembleTransaction(body, wasm.encodeNativeWitness(vector.descriptor_hex, vector.spend.branch,
        vector.spend.preimage_hex, keys.publicKey, signature), JSON.stringify(fixture.manifest));
      wasm.verifyTransaction(wire, JSON.stringify([{ address: vector.address, amount: vector.amount }]), undefined, JSON.stringify(fixture.manifest));
      const inspection = JSON.parse(wasm.inspectTransaction(wire, JSON.stringify(fixture.manifest))) as {
        transaction_id: string; minimum_fee: string; body: { outputs: { amount: string }[] }; witnesses: { profile: string }[];
      };
      if (vector.spend.expected_txid !== undefined) assert.equal(inspection.transaction_id, vector.spend.expected_txid, vector.name);
      assert.equal(inspection.witnesses.length, 1, vector.name);
      assert.equal(BigInt(inspection.body.outputs[0]!.amount) + BigInt(vector.spend.fee), BigInt(vector.amount));
      assert.equal(inspection.minimum_fee, vector.spend.fee);
    } finally { keys.secretKey.fill(0); }
  }
});

test("the primitive WASM membership verifier rejects a modified native UTXO record", async () => {
  const wasm = await protocolBindings();
  for (const vector of fixture.cases) {
    const request = JSON.stringify({api_version:1,anchor:fixture.manifest.finalized,outpoints:[vector.outpoint]});
    wasm.verifyFinalizedUtxoProof(request,JSON.stringify(vector.proof_response));
    const altered = structuredClone(vector.proof_response),record=altered.proofs[0];assert.ok(record);
    const encoded=bytes(record.record);encoded[67]=(encoded[67]??0)^1;record.record=hex(encoded);
    assert.throws(()=>wasm.verifyFinalizedUtxoProof(request,JSON.stringify(altered)));
  }
});

test("the real WASM rejects non-32-byte HTLC claims even when the SHA-256 preimage matches", async () => {
  const wasm = await protocolBindings();
  const source = fixture.cases.find((entry) => entry.request.type === "htlc" && entry.spend.branch === "claim");
  assert.ok(source && source.request.type === "htlc");
  const session = await NativeLockSession.fromManifest(fixture.manifest);
  const manifest = JSON.stringify(fixture.manifest);
  const body = wasm.encodeTransactionBody(JSON.stringify({ valid_from_height: "101", valid_until_height: "199", inputs: [{ transaction_id: source.outpoint.transaction_id, output_index: String(source.outpoint.output_index) }], outputs: [{ address: source.spend.destination, amount: source.amount }] }), manifest);
  for (const length of [1, 31, 33, 64]) {
    const preimage = "ab".repeat(length);
    const descriptor = session.create({ ...source.request, hash_hex: session.hash(preimage) });
    assert.equal(descriptor.hash_hex, session.hash(preimage));
    assert.throws(() => wasm.encodeNativeWitness(descriptor.descriptor_hex, "claim", preimage, bytes(source.public_key_hex), new Uint8Array(3309)), Error, `${length}-byte HTLC witness`);
    assert.throws(() => wasm.quoteNativeTransaction(body, JSON.stringify([{ descriptor_hex: descriptor.descriptor_hex, branch: "claim", preimage_hex: preimage }]), manifest), Error, `${length}-byte HTLC quote`);
    assert.throws(() => wasm.nativeLockSigningMessage(body, "0", JSON.stringify({ address: descriptor.address, amount: source.amount }), descriptor.descriptor_hex, "claim", preimage, manifest), Error, `${length}-byte HTLC signing request`);
    const hashlock = session.create({ type: "hashlock", owner_address: source.request.claim_address, hash_hex: session.hash(preimage) });
    assert.ok(wasm.encodeNativeWitness(hashlock.descriptor_hex, "claim", preimage, bytes(source.public_key_hex), new Uint8Array(3309)).length > 0, `${length}-byte standalone hashlock witness`);
    assert.ok(wasm.quoteNativeTransaction(body, JSON.stringify([{ descriptor_hex: hashlock.descriptor_hex, branch: "claim", preimage_hex: preimage }]), manifest).length > 0, `${length}-byte standalone hashlock quote`);
    assert.equal(wasm.nativeLockSigningMessage(body, "0", JSON.stringify({ address: hashlock.address, amount: source.amount }), hashlock.descriptor_hex, "claim", preimage, manifest).length, 48, `${length}-byte standalone hashlock signing request`);
  }
});


test("a genuinely reviewed native original remains durably reserved across an unrelated empty HD scan",async()=>{
  const capture=readCertifiedNativeCapture(),entry=capture.cases.find(row=>row.name==="htlc-claim");assert.ok(entry);
  const wasm=await protocolBindings(),wallet=await capturedNativeWallet(capture,true),f=capturedNativeClient(entry);
  let posts=0;
  try{
    const session=await NativeLockSession.fromManifest(entry.manifest);
    const review=await wallet.reviewNativeLockSpend(session,f.client,capturedNativeRequest(entry));
    const signed=await wallet.prepareNativeLockSpend(session,review,0,"receive");
    assert.equal("wireHex" in signed,false,"a review hands out no signed bytes");
    let posted="";
    f.routes["POST /v1/transactions"]=({body})=>{
      const wire=(body as{wire_hex:string}).wire_hex;posted=wire;
      wasm.verifyTransaction(bytes(wire),JSON.stringify([{address:entry.descriptor.address,amount:review.inputAmount.toString()}]),
        undefined,session.transactionManifest(review));
      posts++;return json({api_version:1,transaction_id:signed.transactionId,lifecycle:"processing"});
    };
    const sent=await wallet.submit(f.client,signed);assert.equal(sent.transactionId,signed.transactionId);assert.equal(posts,1);
    assert.equal(sent.wireHex,posted);
    const height=entry.verified_head.finalized.height;
    f.routes["POST /v1/address/changes"]=({body})=>json({api_version:1,after_height:(body as{after_height:number}).after_height,
      indexed_height:height,changes:[],resync:[]});
    f.routes["POST /v1/address/balances"]=({body})=>json({api_version:1,indexed_height:height,
      balances:(body as{addresses:string[]}).addresses.map(address=>({address,balance:"0",utxos:0}))});
    await assert.rejects(wallet.prepare(f.client,{to:wallet.address(1),amount:1n,feePerMass:1n}),{code:"insufficient"});
    assert.equal(wallet.openTransfers()[0]?.wireHex,posted,"HD absence cannot release a native original");
    const competing=await wallet.prepareNativeLockSpend(session,review,0,"receive");
    await assert.rejects(wallet.submit(f.client,competing),/holds these outputs/);assert.equal(posts,1);
  }finally{await wallet.close();}
});
