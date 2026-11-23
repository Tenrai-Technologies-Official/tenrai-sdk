// node examples/node-info.mjs [url]
import { TenraiClient, formatTrai } from "@tenrai/sdk";

const client = new TenraiClient({ url: process.argv[2] });

/** @param {number} hashes */
const rate = (hashes) => {
  const units = ["H/s", "kH/s", "MH/s", "GH/s", "TH/s", "PH/s"];
  let step = 0;
  while (hashes >= 1000 && step < units.length - 1) {
    hashes /= 1000;
    step += 1;
  }
  return `${hashes.toFixed(2)} ${units[step]}`;
};

try {
  const [info, supply, rates] = await Promise.all([
    client.node.info(),
    client.economics.supply(),
    client.chain.rates(),
  ]);
  console.log(`${client.url} ${info.network}, node ${info.node_version}`);
  console.log(`finalized height ${info.finalized.height}, cut ${info.finalized.cut_id.slice(0, 16)}`);
  console.log(`circulating ${formatTrai(supply.circulating_supply)} of ${formatTrai(supply.max_supply)} TRAI`);
  console.log(`network ${rate(rates.network_hashes_per_second)}`);
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
