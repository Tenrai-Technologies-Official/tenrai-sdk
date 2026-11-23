import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient } from "../src/index.ts";
import { json, routedFetch } from "./support/fetch.ts";

test("sorted key pages keep the fixed anchor and advance empty pages without owned-key requests", async () => {
  const cursor = "ab".repeat(48);
  const pages = [
    { api_version: 1 as const, at_height: 9, keys: [], next: cursor },
    { api_version: 1 as const, at_height: 9, keys: ["cd".repeat(48)], next: null },
  ];
  const queries: URLSearchParams[] = [];
  const { fetch } = routedFetch({
    "GET /v1/private/nullifier-keys": (request) => {
      queries.push(new URL(request.url).searchParams);
      return json(pages.shift());
    },
  });
  const client = new TenraiClient({ fetch });
  const first = await client.privateTransfers.nullifierKeys({ atHeight: 9, limit: 512 });
  assert.deepEqual(first.keys, []);
  assert.equal(first.next, cursor);
  await client.privateTransfers.nullifierKeys({ atHeight: 9, after: first.next!, limit: 512 });
  assert.equal(queries[0]?.get("at_height"), "9");
  assert.equal(queries[0]?.has("after"), false);
  assert.equal(queries[1]?.get("after"), cursor);
  assert.deepEqual([...queries[1]!.keys()].sort(), ["after", "at_height", "limit"]);
  assert.throws(() => client.privateTransfers.nullifierKeys({ atHeight: -1 }));
  assert.throws(() => client.privateTransfers.nullifierKeys({ atHeight: 9, after: "AB" }));
});
