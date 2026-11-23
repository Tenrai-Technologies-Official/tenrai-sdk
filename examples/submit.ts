// node examples/submit.ts <wire hex> [url]
import { TenraiClient } from "@tenrai/sdk";

const [wireHex, url] = process.argv.slice(2);
if (!wireHex) {
  console.error("usage: node examples/submit.ts <wire hex> [url]");
  process.exit(1);
}
const client = new TenraiClient({ url });

try {
  const receipt = await client.transactions.submit(wireHex);
  console.log(`accepted ${receipt.transaction_id} (${receipt.lifecycle})`);

  const final = await client.transactions.waitForFinal(receipt.transaction_id, { timeoutMillis: 10 * 60_000 });
  if (final.lifecycle === "finalized") {
    console.log(`final in cut ${final.finalized_cut?.height}`);
  } else {
    console.log(`failed: ${final.failure}`);
  }
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
