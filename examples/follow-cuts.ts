// node examples/follow-cuts.ts [url]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { TenraiClient, formatTrai, parseAtoms } from "@tenrai/sdk";

const saved = ".last-height";
const client = new TenraiClient({ url: process.argv[2] });
const afterHeight = existsSync(saved) ? Number(readFileSync(saved, "utf8")) : undefined;
const events = client.events(afterHeight === undefined ? {} : { afterHeight });

events.on("checkpoint", (checkpoint) => {
  console.log(`connected, node at height ${checkpoint.finalized.height}`);
});

events.on("cut", (event) => {
  const paid = event.rewards.reduce((total, reward) => total + parseAtoms(reward.amount), 0n);
  console.log(`cut ${event.cut.height}: ${event.executed_work} blocks executed, ${formatTrai(paid)} TRAI paid`);
  writeFileSync(saved, String(event.cut.height));
});

events.on("resync", ({ finalized }) => {
  console.log(`cuts before ${finalized.height} can no longer be replayed; read the state you need over REST`);
});

events.on("close", ({ code, retryInMillis }) => {
  console.log(`closed (${code}), reconnecting in ${Math.round(retryInMillis ?? 0)} ms`);
});

events.on("error", (error) => console.error(error.message));

process.on("SIGINT", () => {
  events.close();
});
