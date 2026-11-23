import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient, pages } from "../src/index.ts";
import { json, scriptedFetch } from "./support/fetch.ts";

const ADDRESS = "ttrai1qyqszqgpqyqszqgpqyqszqgpqyqszqgp";

test("pages follows next_cursor until the last page", async () => {
  const { fetch, seen } = scriptedFetch([
    json({ utxos: [1, 2], next_cursor: "abc" }),
    json({ utxos: [3], next_cursor: null }),
  ]);
  const client = new TenraiClient({ fetch });
  const seenUtxos: unknown[] = [];
  for await (const page of pages((cursor) => client.address.utxos(ADDRESS, { cursor }))) {
    seenUtxos.push(...page.utxos);
  }
  assert.deepEqual(seenUtxos, [1, 2, 3]);
  assert.equal(seen[1]?.url.searchParams.get("cursor"), "abc");
});

test("pages takes another cursor, such as the cut list's next_before", async () => {
  const { fetch, seen } = scriptedFetch([
    json({ cuts: [{ cut: { height: 30 } }], next_before: 30 }),
    json({ cuts: [{ cut: { height: 29 } }], next_before: null }),
  ]);
  const client = new TenraiClient({ fetch });
  const heights: number[] = [];
  for await (const page of pages((before?: number) => client.cuts.list({ before, limit: 1 }), (page) => page.next_before)) {
    heights.push(...page.cuts.map((summary) => summary.cut.height));
  }
  assert.deepEqual(heights, [30, 29]);
  assert.equal(seen[1]?.url.searchParams.get("before"), "30");
});
