import type { PublicAmountCursor, PublicLargestCoinPage } from "./public-coin-store.ts";
import type { AddressHistoryPage } from "../types/address.ts";
import type { TransactionView } from "../types/transaction.ts";

const ID = /^[0-9a-f]{96}$/;
const ADDRESS = /^(?:trai|ttrai|dtrai)1[02-9ac-hj-np-z]{8,120}$/;
const FRAME = /^0054524d010[123](?:[0-9a-f]{2})+$/;
const MAX_PAGES = 40;
const MAX_DETAILS = 256;

// Start just below two atoms in the amount index. A page of known outputs must not hide a new one.
export async function unreadOutputs(
  page: (after: PublicAmountCursor) => Promise<PublicLargestCoinPage>,
  known: (id: string) => boolean,
  active: () => boolean,
) {
  let after = { amount: 2n, key: "f".repeat(104) };
  const unread = new Map<string, PublicLargestCoinPage["coins"][number]>();
  for (let n = 0; n < MAX_PAGES && active(); n++) {
    const { coins, nextAfter } = await page(after);
    if (!active()) return [];
    for (const coin of coins) {
      if (coin.amount === 1n && !known(coin.transactionId)) unread.set(coin.transactionId, coin);
    }
    if (!nextAfter || nextAfter.amount !== 1n || (after.amount === 1n && nextAfter.key <= after.key)) break;
    after = nextAfter;
  }
  return [...unread.values()].sort((a, b) => b.height - a.height).slice(0, MAX_DETAILS);
}

interface Source {
  addresses: string[];
  owns(address: string): boolean;
  known(id: string): boolean;
  checked(id: string): void;
  history(address: string, cursor?: string): Promise<AddressHistoryPage>;
  transaction(id: string): Promise<TransactionView>;
  coins?: () => Promise<{ address: string; transactionId: string; amount: bigint; height: number }[]>;
  active(): boolean;
  pause(): Promise<void>;
}

interface Candidate {
  id: string;
  height: number;
  sent: boolean;
  atom: boolean;
  net: bigint;
}

// Use a separate cursor. The activity window may have discarded both handshake transactions.
export async function* recoverFrames(source: Source) {
  const candidates = new Map<string, Candidate>();
  let pages = 0;
  let partial = false;
  // A local one-atom output can identify a new message even without address history.
  if (source.coins) {
    const coins = await source.coins();
    if (!source.active()) return;
    for (const coin of coins.slice(0, MAX_DETAILS)) {
      if (coin.amount !== 1n || !source.owns(coin.address) || !ID.test(coin.transactionId) ||
          !Number.isSafeInteger(coin.height) || coin.height < 0 || source.known(coin.transactionId)) continue;
      candidates.set(coin.transactionId, { id: coin.transactionId, height: coin.height, atom: true, sent: false, net: 1n });
    }
  }
  for (const address of new Set(source.addresses)) {
    if (!ADDRESS.test(address) || !source.owns(address)) continue;
    let cursor: string | undefined;
    let previous = Infinity;
    const seen = new Set<string>();
    do {
      if (pages >= MAX_PAGES) {
        partial = true;
        break;
      }
      if (pages++) await source.pause();
      if (!source.active()) return;
      let page;
      try {
        page = await source.history(address, cursor);
      } catch {
        partial = true;
        break;
      }
      if (!source.active()) return;
      if (page.address !== address || !Number.isSafeInteger(page.indexed_height) ||
          !Array.isArray(page.events) || page.events.length > 256 ||
          (page.next_cursor != null && (!page.events.length || typeof page.next_cursor !== "string" ||
            !page.next_cursor || page.next_cursor.length > 4096 || seen.has(page.next_cursor)))) {
        throw new Error("Invalid chat history page.");
      }
      for (const row of page.events) {
        const height = row.finalized_height;
        if (!Number.isSafeInteger(height) || height < 0 || height > Math.min(page.indexed_height, previous) ||
            !/^\d{1,39}$/.test(row.amount) || (row.kind !== "received" && row.kind !== "spent")) {
          throw new Error("Invalid chat history event.");
        }
        previous = height;
        const spent = row.kind === "spent";
        const id = spent ? row.transaction_id : row.outpoint.transaction_id;
        if (typeof id !== "string" || !ID.test(id) || source.known(id)) continue;
        const amount = BigInt(row.amount);
        const item = candidates.get(id) ?? { id, height, sent: false, atom: false, net: 0n };
        if (height !== item.height) throw new Error("Conflicting chat transaction heights.");
        item.sent ||= spent;
        item.atom ||= !spent && row.source === "regular" && amount === 1n;
        item.net += spent ? -amount : amount;
        candidates.set(id, item);
      }
      cursor = page.next_cursor ?? undefined;
      if (cursor) seen.add(cursor);
    } while (cursor);
  }

  // The change output can go to a different address. Net value only sets priority.
  const rank = (row: Candidate) => row.atom ? 0 : row.net >= -1_000_000n && row.net <= 0n ? 1 : 2;
  const rows = [...candidates.values()].filter((row) => row.sent || row.atom)
    .sort((a, b) => rank(a) - rank(b) || a.height - b.height);
  // A v1 acceptance names the first eight bytes of its request. Use it only to order reads.
  const byPrefix = new Map(rows.filter((item) => item.sent).map((item) => [item.id.slice(0, 16), item]));
  const tried = new Set<string>();
  let priority: Candidate | undefined;
  let reads = 0;
  let next = 0;
  while (priority || next < rows.length) {
    const row: Candidate = priority ?? rows[next++]!;
    priority = undefined;
    if (tried.has(row.id)) continue;
    tried.add(row.id);
    if (!source.active()) return;
    if (source.known(row.id)) continue;
    if (reads++ >= MAX_DETAILS) {
      partial = true;
      break;
    }
    await source.pause();
    if (!source.active()) return;
    let view;
    try {
      view = await source.transaction(row.id);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status !== 404 && status !== 410) throw error;
      partial = true;
      continue;
    }
    if (!source.active()) return;
    if (view.transaction_id !== row.id || view.status?.lifecycle !== "finalized" ||
        view.status.transaction_id !== row.id || view.status.finalized_cut?.height !== row.height) {
      partial = true;
      continue;
    }
    const payload = view.payload_hex;
    if (typeof payload !== "string" || payload.length > 2048 || !FRAME.test(payload)) {
      source.checked(row.id);
      continue;
    }
    if (!Array.isArray(view.inputs) || view.inputs.length > 256 || !Array.isArray(view.outputs) || view.outputs.length > 256) continue;
    const inputs = [...new Set(view.inputs.map((input) => input.spends?.address)
      .filter((address): address is string => typeof address === "string" && ADDRESS.test(address)))];
    const sent = inputs.some((address) => source.owns(address));
    const to = view.outputs.find((output) => output.amount === "1" && typeof output.address === "string" && ADDRESS.test(output.address) &&
      source.owns(output.address) !== sent)?.address;
    if (!to || !inputs.length || inputs.length > 16 || (row.sent && !sent)) {
      partial = true;
      continue;
    }
    const time = view.finalized_at_millis ?? null;
    if (time !== null && (!Number.isSafeInteger(time) || time < 0)) continue;
    if (!sent && payload.slice(10, 12) === "02") priority = byPrefix.get(payload.slice(12, 28));
    yield { transaction: row.id, payload_hex: payload, sent, inputs, to, height: row.height, time };
  }
  if (partial) throw new Error("Only part of the chat history is available.");
}
