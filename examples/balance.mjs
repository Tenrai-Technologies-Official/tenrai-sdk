// node examples/balance.mjs <address> [url]
import { TenraiClient, formatTrai } from "@tenrai/sdk";

const usage = () => {
  console.error("usage: node examples/balance.mjs <address> [url]");
  process.exit(1);
};
const address = process.argv[2] ?? usage();
const tenrai = new TenraiClient({ url: process.argv[3] });

try {
  const { balance, utxos, indexed_height } = await tenrai.address.balance(address);
  console.log(`${formatTrai(balance)} TRAI in ${utxos} outputs, at height ${indexed_height}`);
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
