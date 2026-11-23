// node examples/watch-address.mjs <address> [url]
import { TenraiClient, formatTrai } from "@tenrai/sdk";

const usage = () => {
  console.error("usage: node examples/watch-address.mjs <address> [url]");
  process.exit(1);
};
const address = process.argv[2] ?? usage();
const client = new TenraiClient({ url: process.argv[3] });

async function showBalance() {
  const { balance, indexed_height } = await client.address.balance(address);
  console.log(`balance ${formatTrai(balance)} TRAI at height ${indexed_height}`);
}

try {
  await showBalance();
} catch (error) {
  console.error(String(error));
  process.exit(1);
}
const live = client.live();
live.subscribe({
  topic: "addresses",
  addresses: [address],
  onEvent(event) {
    switch (event.type) {
      case "address_changed":
        console.log(`height ${event.data.finalized_height}: balance ${formatTrai(event.data.balance)} TRAI`);
        break;
      case "mempool_tx_seen":
        console.log(`pending ${event.data.transaction_id}`);
        break;
      case "mempool_tx_removed":
        console.log(`${event.data.transaction_id} left the pool: ${event.data.reason}`);
        break;
    }
  },
  onResync: () => showBalance().catch((error) => console.error(String(error))),
  onError: (error) => console.error(error.message),
});

process.on("SIGINT", () => live.close());
