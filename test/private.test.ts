import assert from "node:assert/strict";
import { test } from "node:test";
import { TenraiClient, privateTransfersUsable } from "../src/index.ts";
import type { PrivateTransferStatus } from "../src/index.ts";
import { json, scriptedFetch } from "./support/fetch.ts";

const NODE = "http://127.0.0.1:28701/";

/** What a node reports while private transfers are not active. */
function inactiveStatus(): PrivateTransferStatus {
  return {
    api_version: 1,
    finalized_height: 12,
    active: false,
    protocol: {
      name: "TSP-2 Q1",
      verifier_keys_digest: "c2".repeat(48),
      circuits: [
        { circuit: "transfer", verifier_key_digest: "62".repeat(48) },
        { circuit: "enter-1", verifier_key_digest: "b7".repeat(48) },
        { circuit: "enter-2", verifier_key_digest: "65".repeat(48) },
        { circuit: "exit-1", verifier_key_digest: "55".repeat(48) },
        { circuit: "exit-2", verifier_key_digest: "22".repeat(48) },
      ],
      target_security_bits: 128,
      security_qualification: "incomplete",
      open_review_items: ["soundness of FRI on the lifted single domain"],
      verifier_work_units: 40_000,
      verifier_scratch_bytes: 33_554_432,
      largest_measured_proof_bytes: 1_050_859,
      fits_consensus_limits: true,
    },
    limits: {
      max_proof_bytes: 1_100_000,
      max_wire_bytes: 1_103_546,
      sources: 2,
      outputs: 2,
      statements_per_cut: 4,
      registrations_per_cut: 16,
    },
    fees: {
      multiplier: 10,
      burned_percent: 50,
      schedule_digest: null,
      minimum_fee_per_mass: null,
      minimum_note_value: null,
      transfer_fee: null,
      components: [],
    },
    capacity: {
      cut_interval_millis: 2_500,
      statements_per_minute: 96,
      recent_cuts: 0,
      recent_statements: 0,
      recent_registrations: 0,
    },
    notes: { appended: 0, capacity: "18446744073709551616", records: 0, confidential_atoms: "0" },
    pool: { statements: 0, registrations: 0, bytes: 0 },
  };
}

test("the private status comes from the node's status route", async () => {
  const { fetch, seen } = scriptedFetch([json(inactiveStatus())]);
  const client = new TenraiClient({ url: NODE, fetch });
  const status = await client.privateTransfers.status();
  assert.equal(seen[0]?.url.href, `${NODE}v1/private/status`);
  assert.equal(status.active, false);
  assert.equal(status.protocol.target_security_bits, 128);
  assert.deepEqual(
    status.protocol.circuits.map((key) => key.circuit),
    ["transfer", "enter-1", "enter-2", "exit-1", "exit-2"],
  );
});

test("private transfers stay unusable until active, within limits and qualified", () => {
  const status = inactiveStatus();
  status.protocol.fits_consensus_limits = false;
  assert.equal(privateTransfersUsable(status), false);
  status.active = true;
  assert.equal(privateTransfersUsable(status), false, "proofs above the consensus limit");
  status.protocol.fits_consensus_limits = true;
  assert.equal(privateTransfersUsable(status), false, "an incomplete security qualification");
  status.protocol.security_qualification = "complete";
  assert.equal(privateTransfersUsable(status), true);
  status.protocol.security_qualification = "internally_qualified";
  assert.equal(privateTransfersUsable(status), true, "completed internal qualification is usable");
  status.protocol.fits_consensus_limits = false;
  assert.equal(privateTransfersUsable(status), false, "qualification never overrides proof bounds");
  status.protocol.fits_consensus_limits = true;
  status.active = false;
  assert.equal(privateTransfersUsable(status), false);
});

test("a wallet reads the anchor and pages through notes and records", async () => {
  const anchor = {
    api_version: 1,
    height: 40,
    head: "aa",
    state: "bb",
    record: "cc",
    registry: "dd",
    notes: 2,
    records: 1,
    confidential_atoms: "9000",
  };
  const notes = {
    api_version: 1,
    notes: [{ leaf_index: 0, entry: "ee", capsule: "ff" }],
    next: 1,
  };
  const records = { api_version: 1, records: [], next: null };
  const { fetch, seen } = scriptedFetch([json(anchor), json(notes), json(records)]);
  const client = new TenraiClient({ url: NODE, fetch });

  assert.equal((await client.privateTransfers.anchor()).height, 40);
  const page = await client.privateTransfers.notes({ from: 0, limit: 1 });
  assert.equal(page.next, 1);
  assert.equal((await client.privateTransfers.records({ from: 1 })).next, null);
  assert.equal(seen[0]?.url.href, `${NODE}v1/private/anchor`);
  assert.equal(seen[1]?.url.href, `${NODE}v1/private/notes?from=0&limit=1`);
  assert.equal(seen[2]?.url.href, `${NODE}v1/private/records?from=1`);
});

test("a wallet pages through nullifiers and looks a statement up by its digest", async () => {
  const nullifiers = {
    api_version: 1,
    nullifiers: [{ height: 9, nullifier: "ab".repeat(48) }],
    next_height: 10,
  };
  const statement = {
    api_version: 1,
    class: "exit",
    digest: "cd".repeat(48),
    height: 9,
    cut_id: "ef".repeat(48),
    confirmations: 3,
    work_confirmations: 12,
    finalized_at_millis: 1_790_000_000_000,
    details: null,
  };
  const items = { api_version: 1, height: 9, registrations: [], statements: [{ class: "exit", digest: "cd".repeat(48) }] };
  const { fetch, seen } = scriptedFetch([json(nullifiers), json(statement), json(items)]);
  const client = new TenraiClient({ url: NODE, fetch });
  const page = await client.privateTransfers.nullifiers({ fromHeight: 9, limit: 64 });
  assert.equal(page.next_height, 10);
  assert.equal((await client.privateTransfers.statement("cd".repeat(48))).class, "exit");
  assert.equal(seen[0]?.url.href, `${NODE}v1/private/nullifiers?from_height=9&limit=64`);
  assert.equal(seen[1]?.url.href, `${NODE}v1/private/statements/${"cd".repeat(48)}`);
  assert.equal((await client.privateTransfers.cutItems(9)).statements[0]?.class, "exit");
  assert.equal(seen[2]?.url.href, `${NODE}v1/private/cuts/9`);
  assert.throws(() => client.privateTransfers.statements({ limit: 101 }), RangeError);
  assert.throws(() => client.privateTransfers.statements({ before: -1 }), RangeError);
  assert.throws(() => client.privateTransfers.statement("cd"), TypeError);
  assert.throws(() => client.privateTransfers.nullifiers({ fromHeight: -1 }), RangeError);
});

test("page bounds are checked before any request", () => {
  const { fetch } = scriptedFetch([]);
  const client = new TenraiClient({ url: NODE, fetch });
  assert.throws(() => client.privateTransfers.notes({ limit: 513 }), RangeError);
  assert.throws(() => client.privateTransfers.records({ from: -1 }), RangeError);
});

test("each class of private submission goes to its own route as hex", async () => {
  const receipt = (id: string) => json({ api_version: 1, id });
  const { fetch, seen } = scriptedFetch([receipt("01"), receipt("02"), receipt("03"), receipt("04")]);
  const client = new TenraiClient({ url: NODE, fetch });
  const api = client.privateTransfers;

  assert.equal((await api.submitRegistration("0a0b")).id, "01");
  assert.equal((await api.submitTransfer("0c")).id, "02");
  assert.equal((await api.submitEnter("0d")).id, "03");
  assert.equal((await api.submitExit("0e")).id, "04");
  assert.deepEqual(
    seen.map((request) => request.url.pathname),
    ["/v1/private/registrations", "/v1/private/transfers", "/v1/private/enters", "/v1/private/exits"],
  );
  assert.deepEqual(
    seen.map((request) => request.method),
    ["POST", "POST", "POST", "POST"],
  );
  assert.equal(seen[0]?.body, JSON.stringify({ bytes: "0a0b" }));
});

test("a submission that is not lowercase hex never leaves the client", () => {
  const { fetch } = scriptedFetch([]);
  const client = new TenraiClient({ url: NODE, fetch });
  assert.throws(() => client.privateTransfers.submitTransfer("ABC"), TypeError);
  assert.throws(() => client.privateTransfers.submitExit("0"), TypeError);
});

test("the list of private transactions asks page by page", async () => {
  const list = { api_version: 1, statements: [{ class: "transfer", digest: "cd".repeat(48), height: 9, confirmations: 3, finalized_at_millis: 1_790_000_000_000 }], next_before: 9 };
  const { fetch, seen } = scriptedFetch([json(list), json({ ...list, statements: [], next_before: null })]);
  const client = new TenraiClient({ url: NODE, fetch });
  assert.equal((await client.privateTransfers.statements({ limit: 25 })).next_before, 9);
  assert.equal(seen[0]?.url.href, `${NODE}v1/private/statements?limit=25`);
  assert.equal((await client.privateTransfers.statements({ before: 9, limit: 25 })).next_before, null);
  assert.equal(seen[1]?.url.href, `${NODE}v1/private/statements?before=9&limit=25`);
});
