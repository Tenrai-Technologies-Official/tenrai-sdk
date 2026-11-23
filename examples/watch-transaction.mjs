// node examples/watch-transaction.mjs <transaction id> [url]
import { TenraiClient } from "@tenrai/sdk";

const usage = () => {
  console.error("usage: node examples/watch-transaction.mjs <transaction id> [url]");
  process.exit(1);
};
const id = process.argv[2] ?? usage();
const tenrai = new TenraiClient({ url: process.argv[3] });

const status = tenrai.transactions.watch(id);
status.on("status", (update) => console.log(update.lifecycle));
status.on("final", (update) => {
  console.log(update.lifecycle === "finalized" ? `final in cut ${update.finalized_cut?.height}` : `failed: ${update.failure}`);
});
status.on("error", (error) => console.error(error.message));
