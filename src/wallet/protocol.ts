import { TenraiWalletError } from "../errors.ts";
import type { Network } from "../types/common.ts";
import type { TransactionManifest } from "../types/transaction.ts";
import type { Bindings } from "./runtime.ts";

export const PUBLIC_KEY_BYTES = 1952;
export const SIGNATURE_BYTES = 3309;
const MESSAGE_BYTES = 48;
const HASH = /^[0-9a-f]{96}$/;
const COUNT = /^(0|[1-9][0-9]{0,38})$/;
const MAX_JSON_CHARS = 256 * 1024;

export interface Rules {
  network: Network;
  chainId: string;
  finalizedHeight: bigint;
  maxInputs: number;
  maxOutputs: number;
  maxWitnesses: number;
  maxWireBytes: number;
  minimumFeePerMass: bigint;
  maxMass: bigint;
  maxPayloadBytes: number;
  maxValidityCuts: bigint;
}

export interface Quote {
  mass: bigint;
  minimumFee: bigint;
  witnesses: number;
}

export interface BodyView {
  transactionId: string;
  inputs: { transactionId: string; outputIndex: number }[];
  outputs: { address: string; amount: bigint }[];
}

export interface BodyRequest {
  valid_from_height: string;
  valid_until_height: string;
  inputs: { transaction_id: string; output_index: string }[];
  outputs: { address: string; amount: string }[];
  payload_hex?: string;
  operation?: { type: string; data: Record<string, string> };
}

export type WitnessProfile = "inline" | "referenced";

/** The Rust transaction rules bound to one node's manifest; every answer is checked again. */
export class ProtocolRules {
  readonly rules: Rules;
  readonly #wasm: Bindings;
  readonly #manifest: string;

  constructor(wasm: Bindings, manifest: TransactionManifest) {
    this.#wasm = wasm;
    this.#manifest = call("validateManifest", () => wasm.validateManifest(JSON.stringify(manifest)));
    this.rules = rules(parse(this.#manifest, "manifest"));
  }

  transactionManifest(): string { return this.#manifest; }

  parseAddress(text: string, network: Network = this.rules.network): string {
    if (typeof text !== "string" || text.length === 0 || text.length > 128) {
      throw new TenraiWalletError("the address is invalid", "invalid");
    }
    return call("parseAddress", () => this.#wasm.parseAddress(text.trim(), network));
  }

  encodeBody(request: BodyRequest): Uint8Array {
    const body = call("encodeTransactionBody", () =>
      this.#wasm.encodeTransactionBody(JSON.stringify(request), this.#manifest),
    );
    if (body.length === 0 || body.length > this.rules.maxWireBytes) {
      throw new TenraiWalletError("the transaction body is too large", "too-heavy");
    }
    return body;
  }

  inspectBody(body: Uint8Array): BodyView {
    const view = parse(call("inspectTransactionBody", () => this.#wasm.inspectTransactionBody(body, this.#manifest)), "body");
    if (hash(view["chain_id"]) !== this.rules.chainId || !Array.isArray(view["inputs"]) || !Array.isArray(view["outputs"])) {
      throw new TenraiWalletError("the protocol package built a body for another chain", "rejected");
    }
    return {
      transactionId: hash(view["transaction_id"]),
      inputs: view["inputs"].map((input: Record<string, unknown>) => ({
        transactionId: hash(input["transaction_id"]),
        outputIndex: Number(count(input["output_index"])),
      })),
      outputs: view["outputs"].map((output: Record<string, unknown>) => ({
        address: String(output["address"]),
        amount: count(output["amount"]),
      })),
    };
  }

  /** The protocol package refuses to quote a transaction over the limits, which counts as too heavy. */
  quote(body: Uint8Array, profiles: WitnessProfile[]): Quote {
    let text: string;
    try {
      text = profiles.includes("referenced")
        ? this.#wasm.quoteTransactionWithInputProfiles(body, JSON.stringify(profiles), this.#manifest)
        : this.#wasm.quoteTransaction(body, this.#manifest);
    } catch {
      throw new TenraiWalletError("the transaction is heavier than the node accepts", "too-heavy");
    }
    const quote = parse(text, "quote");
    const mass = count(quote["mass"]);
    if (mass > this.rules.maxMass) {
      throw new TenraiWalletError("the transaction is heavier than the node accepts", "too-heavy");
    }
    return { mass, minimumFee: count(quote["minimum_fee"]), witnesses: Number(count(quote["witnesses"])) };
  }

  spendMessage(body: Uint8Array, index: number, previous: { address: string; amount: bigint }): Uint8Array {
    const message = call("spendMessage", () =>
      this.#wasm.spendMessage(
        body,
        String(index),
        JSON.stringify({ address: previous.address, amount: previous.amount.toString() }),
        this.#manifest,
      ),
    );
    return sized(message, MESSAGE_BYTES, "spend message");
  }

  operationMessage(body: Uint8Array): Uint8Array {
    const message = call("operationMessage", () => this.#wasm.operationMessage(body, this.#manifest));
    return sized(message, MESSAGE_BYTES, "operation message");
  }

  possessionMessage(body: Uint8Array): Uint8Array {
    const message = call("possessionMessage", () => this.#wasm.possessionMessage(body, this.#manifest));
    return sized(message, MESSAGE_BYTES, "possession message");
  }

  witness(profile: WitnessProfile, publicKey: Uint8Array, signature: Uint8Array): Uint8Array {
    return profile === "inline"
      ? call("encodeWitness", () => this.#wasm.encodeWitness(publicKey, signature))
      : call("encodeWitnessWithProfile", () => this.#wasm.encodeWitnessWithProfile("referenced", null, signature));
  }

  assemble(body: Uint8Array, witnesses: Uint8Array): Uint8Array {
    const wire = call("assembleTransaction", () => this.#wasm.assembleTransaction(body, witnesses, this.#manifest));
    if (wire.length > this.rules.maxWireBytes) {
      throw new TenraiWalletError("the signed transaction is too large", "too-heavy");
    }
    return wire;
  }

  inspect(wire: Uint8Array): { transactionId: string; mass: bigint } {
    const view = parse(call("inspectTransaction", () => this.#wasm.inspectTransaction(wire, this.#manifest)), "transaction");
    return { transactionId: hash(view["transaction_id"]), mass: count(view["mass"]) };
  }

  /** Throws unless every input, and the owner of an operation, signed exactly this transaction. */
  verify(
    wire: Uint8Array,
    previous: { address: string; amount: bigint }[],
    referenced: Uint8Array[],
    owner?: string,
  ): void {
    const outputs = JSON.stringify(previous.map((output) => ({ address: output.address, amount: output.amount.toString() })));
    if (referenced.length === 0) {
      call("verifyTransaction", () => this.#wasm.verifyTransaction(wire, outputs, owner, this.#manifest));
      return;
    }
    const keys = JSON.stringify(referenced.map(toHex));
    call("verifyTransactionWithReferencedKeys", () =>
      this.#wasm.verifyTransactionWithReferencedKeys(wire, outputs, owner, keys, this.#manifest),
    );
  }
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function call<T>(method: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TenraiWalletError(`the protocol rules refused ${method}: ${reason}`, "rejected");
  }
}

function parse(text: unknown, label: string): Record<string, unknown> {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_JSON_CHARS) {
    throw new TenraiWalletError(`the protocol package returned an invalid ${label}`, "rejected");
  }
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TenraiWalletError(`the protocol package returned an invalid ${label}`, "rejected");
  }
  return value as Record<string, unknown>;
}

function count(value: unknown): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value !== "string" || !COUNT.test(value)) {
    throw new TenraiWalletError("the protocol package returned an invalid number", "rejected");
  }
  return BigInt(value);
}

function hash(value: unknown): string {
  if (typeof value !== "string" || !HASH.test(value)) {
    throw new TenraiWalletError("the protocol package returned an invalid id", "rejected");
  }
  return value;
}

function sized(bytes: Uint8Array, length: number, label: string): Uint8Array {
  if (bytes.length !== length) {
    throw new TenraiWalletError(`the protocol package returned a ${label} of the wrong length`, "rejected");
  }
  return bytes;
}

function rules(manifest: Record<string, unknown>): Rules {
  const limits = manifest["transaction_limits"] as Record<string, unknown> | undefined;
  const finalized = manifest["finalized"] as Record<string, unknown> | undefined;
  const network = manifest["network"];
  if (!limits || !finalized || typeof network !== "string") {
    throw new TenraiWalletError("the manifest is incomplete", "rejected");
  }
  const small = (value: unknown) => {
    const number = count(value);
    if (number > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new TenraiWalletError("the manifest holds an out-of-range limit", "rejected");
    }
    return Number(number);
  };
  return {
    network: network as Network,
    chainId: hash(manifest["chain_id"]),
    finalizedHeight: count(finalized["height"]),
    maxInputs: small(limits["max_inputs"]),
    maxOutputs: small(limits["max_outputs"]),
    maxWitnesses: small(limits["max_witnesses"]),
    maxWireBytes: small(limits["max_wire_bytes"]),
    minimumFeePerMass: count(manifest["minimum_fee_per_mass"]),
    maxMass: count(manifest["max_transaction_mass"]),
    maxPayloadBytes: small(manifest["max_transparent_payload_bytes"]),
    maxValidityCuts: count(manifest["max_validity_cuts"]),
  };
}
