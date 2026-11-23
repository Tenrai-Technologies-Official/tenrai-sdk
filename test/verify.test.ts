import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TenraiClient, TenraiSignatureError, type NodeIdentity, type SignedExchange } from "../src/index.ts";
import { nodeIdentity, signedResponses, verifyExchange } from "../src/verify/index.ts";
import { json, scriptedFetch } from "./support/fetch.ts";

interface Recorded {
  method: string;
  target: string;
  request_body_hex: string;
  status: number;
  response_body_hex: string;
  nonce: string;
  headers: Record<string, string>;
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/signed-exchanges.json", import.meta.url), "utf8")) as {
  identity: NodeIdentity;
  exchanges: Recorded[];
};
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const flipped = (data: Uint8Array, index: number) => data.map((byte, at) => (at === index ? byte ^ 1 : byte));
const publicKey = bytes(fixture.identity.public_key);
const chainId = bytes(fixture.identity.chain_id);
const identity = bytes(fixture.identity.identity);

function exchange(recorded: Recorded): SignedExchange {
  return {
    method: recorded.method,
    target: recorded.target,
    requestBody: bytes(recorded.request_body_hex),
    status: recorded.status,
    responseBody: bytes(recorded.response_body_hex),
    headers: new Headers(recorded.headers),
    nonce: recorded.nonce,
  };
}

test("the identity is the SHAKE256 hash the Rust node derives", () => {
  assert.equal(Buffer.from(nodeIdentity(publicKey)).toString("hex"), fixture.identity.identity);
});

test("every answer the Rust gateway signed verifies, errors included", () => {
  assert.equal(fixture.exchanges.length, 5);
  for (const recorded of fixture.exchanges) {
    verifyExchange(exchange(recorded), publicKey, chainId, identity);
  }
});

test("any change to a signed exchange is detected", () => {
  const recorded = fixture.exchanges[1];
  assert.ok(recorded);
  const changes: Array<(signed: SignedExchange) => void> = [
    (signed) => {
      signed.responseBody = flipped(signed.responseBody, signed.responseBody.length - 2);
    },
    (signed) => {
      signed.status = 201;
    },
    (signed) => {
      signed.target = "/v1/node/info";
    },
    (signed) => {
      signed.method = "POST";
    },
    (signed) => {
      signed.requestBody = new Uint8Array([123, 125]);
    },
    (signed) => signed.headers.set("x-tenrai-tip-height", "1"),
    (signed) => signed.headers.set("x-tenrai-node-identity", "00".repeat(32)),
    (signed) => signed.headers.set("x-tenrai-envelope-version", "2"),
    (signed) => signed.headers.delete("x-tenrai-signature"),
    (signed) => {
      signed.nonce = "01".repeat(32);
    },
  ];
  for (const change of changes) {
    const signed = exchange(recorded);
    change(signed);
    assert.throws(() => verifyExchange(signed, publicKey, chainId, identity), TenraiSignatureError);
  }
  assert.throws(() => verifyExchange(exchange(recorded), publicKey, flipped(chainId, 0), identity), TenraiSignatureError);
});

test("the client asks for a signature, and a recorded answer cannot answer a new request", async () => {
  const recorded = fixture.exchanges[1];
  assert.ok(recorded);
  const { fetch, seen } = scriptedFetch([
    json(fixture.identity),
    (request) => {
      const headers = new Headers(recorded.headers);
      headers.set("x-tenrai-request-nonce", request.headers.get("x-tenrai-request-nonce") ?? "");
      return new Response(bytes(recorded.response_body_hex), { status: 200, headers });
    },
  ]);
  const client = new TenraiClient({
    fetch,
    retries: 0,
    verify: signedResponses({ identity: fixture.identity.identity, chainId: fixture.identity.chain_id }),
  });
  await assert.rejects(client.node.status(), TenraiSignatureError);
  assert.equal(seen[0]?.url.pathname, "/v1/node/identity");
  assert.equal(seen[0]?.headers.has("x-tenrai-request-nonce"), false);
  assert.match(seen[1]?.headers.get("x-tenrai-request-nonce") ?? "", /^[0-9a-f]{64}$/);
});

test("an unsigned answer is refused", async () => {
  const { fetch } = scriptedFetch([json(fixture.identity), json({ api_version: 1 })]);
  const client = new TenraiClient({ fetch, retries: 0, verify: signedResponses({ identity: fixture.identity.identity }) });
  await assert.rejects(client.node.status(), /not signed/);
});

test("a key that does not hash to the pinned identity is refused", async () => {
  const other = { ...fixture.identity, public_key: "11".repeat(1952) };
  const { fetch } = scriptedFetch([json(other)]);
  const client = new TenraiClient({ fetch, retries: 0, verify: signedResponses({ identity: fixture.identity.identity }) });
  await assert.rejects(client.node.status(), TenraiSignatureError);
});

test("a server on another chain is refused", async () => {
  const { fetch } = scriptedFetch([json(fixture.identity)]);
  const client = new TenraiClient({
    fetch,
    retries: 0,
    verify: signedResponses({ identity: fixture.identity.identity, chainId: "00".repeat(48) }),
  });
  await assert.rejects(client.node.status(), /another chain/);
});
