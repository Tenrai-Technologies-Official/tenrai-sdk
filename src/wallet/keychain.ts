import { TenraiWalletError } from "../errors.ts";
import type { Network } from "../types/common.ts";
import type { Signer } from "./plan.ts";
import { PUBLIC_KEY_BYTES } from "./protocol.ts";
import type { Bindings } from "./runtime.ts";
import type { Branch } from "./types.ts";

export const MIN_VALIDATOR_CONSENSUS_KEY_INDEX = 0x7fff_0000;
export const DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX = 0x7fff_ffff;
export const DEFAULT_VALIDATOR_ROTATION_KEY_INDEX = DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX - 1;

export type WalletRoot = InstanceType<Bindings["WalletRoot"]>;

/** The keys of one account as far as they were derived; the secret parts stay in the WASM. */
export class KeyChain {
  readonly #wasm: Bindings;
  readonly #network: Network;
  readonly #account: number;
  #root: WalletRoot | undefined;
  readonly #derived = new Map<string, { publicKey: Uint8Array; address: string }>();
  readonly #paths = new Map<string, { branch: Branch; index: number }>();

  constructor(wasm: Bindings, root: WalletRoot, network: Network, account: number) {
    this.#wasm = wasm;
    this.#root = root;
    this.#network = network;
    this.#account = account;
  }

  root(): WalletRoot {
    if (!this.#root) {
      throw new TenraiWalletError("the wallet is closed", "invalid");
    }
    return this.#root;
  }

  path(address: string): { branch: Branch; index: number } | undefined {
    return this.#paths.get(address);
  }

  key(branch: Branch, index: number): { publicKey: Uint8Array; address: string } {
    if (!Number.isSafeInteger(index) || index < 0 || index >= 0x80000000) {
      throw new RangeError("address index must be from 0 to 2^31 - 1");
    }
    const path = `${branch}:${index}`;
    const known = this.#derived.get(path);
    if (known) {
      return known;
    }
    const publicKey = this.root().derivePublicKey(String(this.#account), branch, String(index));
    if (publicKey.length !== PUBLIC_KEY_BYTES) {
      throw new TenraiWalletError("the protocol package derived an invalid public key", "rejected");
    }
    const derived = { publicKey, address: this.#wasm.addressFromPublicKey(publicKey, this.#network) };
    this.#derived.set(path, derived);
    this.#paths.set(derived.address, { branch, index });
    return derived;
  }

  signer(address: string, purpose: "spend" | "operation" | "possession" | "validator"): Signer {
    const path = this.#paths.get(address);
    if (!path) {
      throw new TenraiWalletError("the address belongs to no wallet path", "rejected");
    }
    const root = this.root();
    return {
      publicKey: this.key(path.branch, path.index).publicKey,
      sign: (message) => root.sign(String(this.#account), path.branch, String(path.index), message, purpose),
    };
  }

  validatorSigner(index: number, purpose: "possession" | "validator"): Signer {
    if (
      !Number.isSafeInteger(index) ||
      index < MIN_VALIDATOR_CONSENSUS_KEY_INDEX ||
      index > DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX
    ) {
      throw new TenraiWalletError(
        `validator consensus key index must be a whole number from ${MIN_VALIDATOR_CONSENSUS_KEY_INDEX} to ${DEFAULT_VALIDATOR_CONSENSUS_KEY_INDEX}`,
        "invalid",
      );
    }
    const key = this.key("change", index);
    const root = this.root();
    return {
      publicKey: key.publicKey,
      sign: (message) => root.sign(String(this.#account), "change", String(index), message, purpose),
    };
  }

  close(): void {
    this.#root?.free();
    this.#root = undefined;
    for (const { publicKey } of this.#derived.values()) {
      publicKey.fill(0);
    }
    this.#derived.clear();
  }
}
