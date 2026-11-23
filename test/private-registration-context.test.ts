import test from "node:test";
import assert from "node:assert/strict";
import { registrationHead } from "../src/wallet/private-registration-context.ts";
import { testFinality } from "./support/finality.ts";

test("a head a bridge left behind the wallet's finality is read again, three times at most", async () => {
  const served = [10, 11];
  let floor = 11;
  let asked = 0;
  // The node's anchor first trails what a bridge of another context certified, then catches up.
  class Scan {
    phase = "done";
    height = 0;
    startHeadOnly() { this.phase = "anchor"; }
    next() { return JSON.stringify({ kind: this.phase }); }
    takeAnchor(answer: string) { this.height = (JSON.parse(answer) as { height: number }).height; this.phase = "done"; }
    registrationVerifiedHead() {
      if (this.height < floor) throw new Error("the public money head is behind already verified wallet finality");
      return JSON.stringify({ finalized: { height: this.height } });
    }
    free() {}
  }
  const root = testFinality({});
  const client = { privateTransfers: { anchor: async () => ({ height: served[Math.min(asked++, served.length - 1)] }) } };
  const wasm = { PrivateScan: Scan };
  const scan = await registrationHead(wasm as never, root as never, "development", 0, undefined, client as never, {});
  assert.equal((JSON.parse(scan.registrationVerifiedHead()) as { finalized: { height: number } }).finalized.height, 11);
  assert.equal(asked, 2);
  floor = 50;
  asked = 0;
  await assert.rejects(registrationHead(wasm as never, root as never, "development", 0, undefined, client as never, {}, scan),
    /behind already verified wallet finality/);
  assert.equal(asked, 3);
});
