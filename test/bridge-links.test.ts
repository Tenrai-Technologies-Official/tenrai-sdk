import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeLinks } from "../src/wallet/private-scan-driver.ts";

test("a scan's bridge length is taken as asked, one when it names none, and refused outside 1 to 64", () => {
  assert.equal(bridgeLinks(undefined), 1);
  assert.equal(bridgeLinks(1), 1);
  assert.equal(bridgeLinks(64), 64);
  for (const invalid of [0, 65, 1.5, "4", null]) assert.throws(() => bridgeLinks(invalid));
});
