import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiApiError, TenraiClient } from "../src/index.ts";
import { json, scriptedFetch } from "./support/fetch.ts";

const id = "ab".repeat(48);
test("compact queries are explicit and keep canonical lookups unchanged", async () => {
  const projection = { provenance: "local_validation", transaction_id: id, unsigned_body_hex: "00" };
  const { fetch, seen } = scriptedFetch([
    json({ api_version: 1, code: "not_found", message: "witness pruned", reason: "history_not_held" }, 404),
    json(projection),
  ]);
  const client = new TenraiClient({ url: "http://127.0.0.1:28701", fetch });
  await assert.rejects(client.transactions.get(id), (error) =>
    error instanceof TenraiApiError && error.reason === "history_not_held");
  assert.equal(seen.length, 1, "canonical lookup does not silently return compact data");
  const compact = await client.transactions.compact(id);
  assert.deepEqual(compact, projection);
  assert.equal(seen[1]?.url.pathname, "/v1/transactions/" + id + "/compact");
  assert.equal("wire_hex" in compact, false);
  assert.throws(() => client.transactions.compact("invalid"));
});
