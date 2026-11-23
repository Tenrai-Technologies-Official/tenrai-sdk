import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTrai, parseAtoms, parseTrai, toAtomAmount } from "../src/index.ts";

test("atom amounts round trip through TRAI text without floating point", () => {
  assert.equal(formatTrai("1200005000"), "12.00005");
  assert.equal(formatTrai("1200005000", { fixed: true }), "12.00005000");
  assert.equal(formatTrai("1"), "0.00000001");
  assert.equal(formatTrai(0n), "0");
  assert.equal(formatTrai(-150_000_000n), "-1.5");
  assert.equal(parseTrai("12.00005"), 1_200_005_000n);
  assert.equal(parseTrai("0.00000001"), 1n);
  assert.equal(parseTrai("200000000"), 20_000_000_000_000_000n);
  assert.equal(formatTrai(parseTrai("123456789.87654321")), "123456789.87654321");
});

test("amounts beyond 2^53 stay exact", () => {
  const atoms = "20000000000000001";
  assert.equal(parseAtoms(atoms), 20_000_000_000_000_001n);
  assert.equal(toAtomAmount(parseAtoms(atoms)), atoms);
  assert.equal(formatTrai(atoms), "200000000.00000001");
});

test("malformed amounts are refused", () => {
  for (const text of ["", "01", "1.5", "-1", "1e8", " 1", "0x10"]) {
    assert.throws(() => parseAtoms(text), TypeError, text);
  }
  for (const text of ["1.123456789", ".5", "5.", "-1", "1,5", "1e3", "NaN"]) {
    assert.throws(() => parseTrai(text), TypeError, text);
  }
  assert.throws(() => parseAtoms("340282366920938463463374607431768211456"), RangeError);
  assert.throws(() => toAtomAmount(-1n), RangeError);
  assert.throws(() => toAtomAmount(1.5 as unknown as bigint), TypeError);
});
