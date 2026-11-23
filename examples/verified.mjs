// node examples/verified.mjs <identity> [url]
// Use the identity obtained from the server operator.
import { TenraiClient } from "@tenrai/sdk";
import { signedResponses } from "@tenrai/sdk/verify";

const usage = () => {
  console.error("usage: node examples/verified.mjs <identity> [url]");
  process.exit(1);
};
const identity = process.argv[2] ?? usage();
const client = new TenraiClient({ url: process.argv[3], verify: signedResponses({ identity }) });

try {
  const head = await client.chain.head();
  console.log(`signed head: height ${head.height}, cut ${head.cut_id}`);
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
