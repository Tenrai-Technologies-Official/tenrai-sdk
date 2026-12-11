// The fake nodes of the *.synthetic.ts wallet tests have no finality certificates. Those tests check how
// the wallet plans, signs, journals and resends; certified input proofs are the captured tests' part.
import type { TenraiClient } from "../../src/client.ts";
import type { Coin } from "../../src/wallet/plan.ts";
import { PublicSendEvidence as CertifiedEvidence } from "../../src/wallet/public-send-evidence.ts";

export * from "../../src/wallet/public-send-evidence.ts";

/** Every input set a synthetic wallet had checked before signing, in order. */
export const syntheticInputChecks: { chain: string; inputs: string[] }[] = [];

/** Checks the selected inputs against the fake node's own UTXO pages instead of a certified presence proof. */
export class PublicSendEvidence extends CertifiedEvidence {
  override async verifyCoins(client: TenraiClient, coins: readonly Coin[], chain: string): Promise<bigint | undefined> {
    this.state.assertOpen();
    if (coins.length === 0) return;
    if (coins.length > 8) throw new TypeError("select one to eight public inputs");
    const inputs = coins.map((coin) => coin.transactionId + ":" + coin.outputIndex);
    if (new Set(inputs).size !== inputs.length) throw new TypeError("selected public inputs repeat");
    const manifest = await client.transactions.manifest();
    if (manifest.chain_id !== chain) throw new TypeError("selected inputs belong to another chain");
    for (const owner of new Set(coins.map((coin) => coin.address))) {
      const held = [];
      for (let cursor: string | undefined; ;) {
        const page = await client.address.utxos(owner, { limit: 256, ...(cursor === undefined ? {} : { cursor }) });
        held.push(...page.utxos);
        if (page.next_cursor === null) break;
        if (page.next_cursor === cursor) throw new TypeError("the fake node's UTXO pages do not advance");
        cursor = page.next_cursor;
      }
      for (const coin of coins.filter((row) => row.address === owner)) {
        const row = held.find((utxo) => utxo.outpoint.transaction_id === coin.transactionId && utxo.outpoint.output_index === coin.outputIndex);
        if (!row || BigInt(row.amount) !== coin.amount || row.created_finalized_height !== coin.height) {
          throw new TypeError("canonical selected proof mismatch");
        }
      }
    }
    this.state.assertOpen();
    syntheticInputChecks.push({ chain, inputs });
    return BigInt(manifest.finalized.height);
  }

  override async atCertifiedHead<T>(height: bigint | undefined, until: bigint, sign: () => T): Promise<T | undefined> {
    this.state.assertOpen();
    if (height === undefined || height >= until) throw new Error("Synthetic payment expired");
    return sign();
  }
}
