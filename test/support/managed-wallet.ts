import { Wallet, type WalletOptions, type PrivateNotesOptions } from "../../src/wallet/index.ts";
import { readFileSync } from "node:fs";
import { manifest } from "./wallet.ts";
import { testOutcomes } from "./outcomes.ts";
import {testFinalityGuard,testPersistentPublicCoins} from "./persistent-public-inventory.ts";

/** Testnet has no compiled trust root; its wallets name the genesis of the testnet fixtures. */
export const testnetGenesis = readFileSync(new URL("../fixtures/genesis-testnet.json", import.meta.url), "utf8");
let identity = 0;
/** Explicit component-test commit oracle; genuine Root sealing/signatures are not mocked.
 * This bounded object-local backend is not offered as a production durability implementation.
 * Reopen tests must retain the same provider object and await the first wallet's close.
 */
export function managedProvider(chainId = manifest.chain_id): PrivateNotesOptions {
  const records = new Map<string, Uint8Array>();
  let publicRow: Uint8Array | null = null, owned = false;
  const assertOwned = () => { if (!owned) throw new Error("The test account lease is not owned."); };
  return {
    ...(chainId === manifest.chain_id ? { genesisManifest: testnetGenesis } : {}),
    store: {
      id: "managed-wallet-test-" + (++identity), outcomes: testOutcomes(),
      async acquireSendsLease() {
        if (owned) throw new Error("The test account is already owned.");
        owned = true; let released = false;
        return { release() { if (!released) { released = true; owned = false; } } };
      },
      async read(name) { assertOwned(); return records.get(name)?.slice() ?? null; },
      async write(name, bytes) {
        assertOwned(); if (bytes.byteLength > 32 * 1024 * 1024 + 65536) throw new Error("Test journal exceeds its bound.");
        records.set(name, bytes.slice());
      },
    },
    publicTransfers: {
      chainId,
      async read() { assertOwned(); return publicRow?.slice() ?? null; },
      async write(bytes) {
        assertOwned(); if (bytes.byteLength > 32 * 1024 * 1024 + 40) throw new Error("Test public journal exceeds its bound.");
        publicRow = bytes.slice();
      },
    },
  };
}
export async function managedWallet(mnemonic: string, options: WalletOptions = {network:"testnet"}): Promise<Wallet> {
  const store = managedProvider(options.network === "development" ? "de".repeat(48) : manifest.chain_id);
  return Wallet.fromMnemonic(mnemonic, { ...options,
    publicCoinStore:options.publicCoinStore??testPersistentPublicCoins,
    finalityStore:options.finalityStore??await testFinalityGuard(),
    privateStore: options.privateStore ?? (() => store) });
}
