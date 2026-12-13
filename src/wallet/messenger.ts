import type { PublicAmountCursor, PublicLargestCoinPage } from "./public-coin-store.ts";
import { recoverFrames, unreadOutputs } from "./messenger-history.ts";
import type { TenraiClient } from "../client.ts";
import { TenraiApiError, TenraiNetworkError, TenraiTimeoutError, TenraiWalletError } from "../errors.ts";
import type { TransactionView } from "../types/transaction.ts";
import { isChatText, isMessengerPayload } from "./payload.ts";
import type { SendRequest, SentTransfer, WalletActivity, WalletOutput } from "./types.ts";

/** Longest note, accept text and message in bytes, `protocol/messenger-v1.md`. */
export const MESSENGER_LIMITS = Object.freeze({ note: 218, accept: 202, text: 970 });

/** A chat frame moves one atom and its fee; transactions that moved more carry none. */
const MOST_A_FRAME_MOVES = 1_000_000n;
const PARALLEL_READS = 4;
const MAX_FRAMES = 10_000;
const MAX_FRAME_HEX = 2_048;
const MESSAGE_KIND = "03";
const TRANSACTION_ID = /^[0-9a-f]{96}$/;
const PAYLOAD_HEX = /^(?:[0-9a-f]{2})+$/;
const ADDRESS = /^[a-z0-9]{1,128}$/;

/** A finalized frame as `exportFrames` gives it and `importFrames` takes it back. */
export interface MessengerFrame {
  transactionId: string;
  payloadHex: string;
  /** Whether this wallet sent the transaction. */
  sent: boolean;
  /** The addresses its coins came from. */
  inputs: string[];
  /** The other side's address for a frame this wallet sent, this wallet's for one it received. */
  to: string | null;
  height: number;
  time: number | null;
}

interface Observed {
  transaction: string;
  payload_hex: string;
  sent: boolean;
  inputs: string[];
  to: string | null;
  height: number | null;
  time: number | null;
}

export interface ChatMessage {
  transactionId: string;
  kind: "request" | "accept" | "message";
  mine: boolean;
  /** Null when the text breaks the chat text rule; never shown then. Display it escaped, never as markup. */
  text: string | null;
  /** False only for a request's note, which anyone can read. */
  encrypted: boolean;
  height: number | null;
  time: number | null;
}

export interface Chat {
  /** The request's transaction id names the chat. */
  request: string;
  side: "requester" | "accepter";
  /** Where this wallet's frames go. */
  peer: string;
  /** This wallet's address in the chat. */
  own: string;
  /** The requester's Messenger ID; only the accepter learns it. */
  peerId: string | null;
  /** Set once the chat is accepted; both sides see the same. */
  chatId: string | null;
  /** `request` waits for this wallet's accept, `waiting` for the other side's. */
  state: "request" | "waiting" | "open";
  messages: ChatMessage[];
}

interface MessengerRoot {
  messengerId(): string;
  messengerRequest(note: string): string;
  messengerAccept(request: string, requestPayloadHex: string, text: string): string;
  messengerMessage(chat: string, text: string): string;
  messengerChats(observed: string): string;
}

interface WireChat {
  request: string;
  side: "requester" | "accepter";
  peer: string;
  own: string;
  peer_id: string | null;
  chat_id: string | null;
  requester_key: string;
  capsule: string | null;
  messages: { transaction: string; kind: ChatMessage["kind"]; mine: boolean; text: string | null; encrypted: boolean; height: number | null; time: number | null }[];
}

/** What a wallet lends its messenger; the key stays in the WASM. */
export interface MessengerHost {
  root(): MessengerRoot;
  owns(address: string): boolean;
  primaryAddress?(): string;
  cachedAmounts?(after: PublicAmountCursor): Promise<PublicLargestCoinPage>;
  activity(client: TenraiClient, options: { limit: number }): Promise<WalletActivity[]>;
  outputs(client: TenraiClient,options?:{address?:string;limit?:number}): Promise<WalletOutput[]>;
  send(client: TenraiClient, request: SendRequest): Promise<SentTransfer>;
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

function later(failure: unknown): boolean {
  return (
    failure instanceof TenraiNetworkError ||
    failure instanceof TenraiTimeoutError ||
    (failure instanceof TenraiApiError && (failure.retryable || failure.status >= 500))
  );
}

function cleanFrame(value: unknown): Observed | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const frame = value as Partial<MessengerFrame>;
  const payload = typeof frame.payloadHex === "string" ? frame.payloadHex.toLowerCase() : "";
  const valid =
    typeof frame.transactionId === "string" &&
    TRANSACTION_ID.test(frame.transactionId) &&
    payload.length <= MAX_FRAME_HEX &&
    PAYLOAD_HEX.test(payload) &&
    isMessengerPayload(payload) &&
    typeof frame.sent === "boolean" &&
    Array.isArray(frame.inputs) &&
    frame.inputs.length <= 16 &&
    frame.inputs.every((address) => typeof address === "string" && ADDRESS.test(address)) &&
    (frame.to === null || (typeof frame.to === "string" && ADDRESS.test(frame.to))) &&
    Number.isSafeInteger(frame.height) &&
    (frame.height as number) >= 0 &&
    (frame.time === null || (Number.isSafeInteger(frame.time) && (frame.time as number) >= 0));
  if (!valid) {
    return null;
  }
  return {
    transaction: frame.transactionId as string,
    payload_hex: payload,
    sent: frame.sent as boolean,
    inputs: [...(frame.inputs as string[])],
    to: frame.to as string | null,
    height: frame.height as number,
    time: frame.time as number | null,
  };
}

/** Oldest first; past `limit`, messages give way before any request or accept, which hold a chat's keys. */
function kept(frames: Observed[], limit: number): Observed[] {
  const sorted = [...frames].sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
  if (sorted.length <= limit) {
    return sorted;
  }
  const message = (entry: Observed) => entry.payload_hex.slice(10, 12) === MESSAGE_KIND;
  const keys = sorted.filter((entry) => !message(entry)).slice(-limit);
  const room = limit - keys.length;
  const messages = room > 0 ? sorted.filter(message).slice(-room) : [];
  return [...keys, ...messages].sort((a, b) => (a.height ?? 0) - (b.height ?? 0));
}

function checked(text: string, limit: number, empty = false): string {
  if (typeof text !== "string" || (!empty && !text.trim())) {
    throw new TenraiWalletError("a message needs text", "invalid");
  }
  if (!isChatText(text)) {
    throw new TenraiWalletError("the text holds control, direction or invisible characters", "invalid");
  }
  if (new TextEncoder().encode(text).length > limit) {
    throw new TenraiWalletError(`the text is longer than ${limit} bytes`, "invalid");
  }
  return text;
}

/** The chats of one wallet; every frame pays one atom to the other side and its fee. */
export class Messenger {
  readonly #host: MessengerHost;
  readonly #client: TenraiClient;
  readonly #views = new Map<string, TransactionView | null>();
  readonly #wire = new Map<string, WireChat>();
  #frames = new Map<string, Observed>();
  #missing = false;
  #recovery?: Promise<void>;
  #scanned = false;
  #incomplete = false;
  readonly #checked = new Set<string>();

  /** @internal */
  constructor(host: MessengerHost, client: TenraiClient) {
    this.#host = host;
    this.#client = client;
  }

  /** `TRM-` and eight groups of hex, the same on every device of this wallet; it tells nothing about the phrase. */
  id(): string {
    return this.#host.root().messengerId();
  }

  /**
   * Builds every chat from the wallet's newest `limit` transactions (500 by default) and the frames seen before
   * or imported; throws the read error when a busy node left some unread, and the next call asks only for those.
   */
  async chats(options: { limit?: number; activity?: readonly WalletActivity[]; historyUnavailable?: boolean; finalizedIds?: readonly string[]; signal?: AbortSignal } = {}): Promise<Chat[]> {
    const { signal } = options;
    signal?.throwIfAborted();
    const limit = options.limit ?? 500;
    let withoutHistory = options.historyUnavailable === true;
    let activity = options.activity;
    if (!activity && !withoutHistory) {
      try {
        activity = await this.#host.activity(this.#client, { limit });
      } catch (failure) {
        if (!(failure instanceof TenraiApiError && [404, 410, 501, 503].includes(failure.status))) throw failure;
        withoutHistory = true;
      }
    }
    activity ??= [];
    if (withoutHistory && this.#host.cachedAmounts) {
      const known = (id: string) => this.#frames.has(id) || this.#views.has(id);
      const coins = await unreadOutputs((after) => this.#host.cachedAmounts!(after), known, () => !signal?.aborted);
      activity = [...coins.map((coin) => ({
        transactionId: coin.transactionId, height: coin.height, received: 1n, spent: 0n, sources: ["regular" as const],
      })), ...activity];
    }
    signal?.throwIfAborted();
    const finalizedIds = (options.finalizedIds ?? []).slice(0, 128).filter((id) => TRANSACTION_ID.test(id));
    const recent = activity
      // A reward payout carries no frame, a transfer that spent a reward may.
      .filter((entry) => entry.transactionId !== null && !(entry.spent === 0n && !entry.sources.includes("regular")))
      .filter((entry) => (entry.received > entry.spent ? entry.received - entry.spent : entry.spent - entry.received) <= MOST_A_FRAME_MOVES)
      .map((entry) => entry.transactionId as string);
    const wanted = [...new Set([...finalizedIds, ...recent])].filter((id) => !this.#views.has(id) && !this.#frames.has(id));
    let next = 0;
    let failed: unknown;
    const read = async () => {
      for (let id = wanted[next]; id !== undefined; id = wanted[next]) {
        next += 1;
        try {
          signal?.throwIfAborted();
          const view = await this.#client.transactions.get(id, { signal });
          if (view.transaction_id === id && view.status.lifecycle === "finalized") this.#views.set(id, view);
        } catch (failure) {
          signal?.throwIfAborted();
          if (later(failure)) {
            failed ??= failure;
          } else {
            // A pruning node no longer has it, or its answer is unusable; it is not asked again.
            this.#views.set(id, null);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_READS, wanted.length) }, read));
    if (failed !== undefined) {
      throw failed;
    }
    signal?.throwIfAborted();
    const owns = (address: string) => this.#host.owns(address);
    const observed = new Map(this.#frames);
    for (const view of this.#views.values()) {
      if (!view || !isMessengerPayload(view.payload_hex)) {
        continue;
      }
      const inputs = [...new Set(view.inputs.map((input) => input.spends?.address).filter((address): address is string => typeof address === "string"))];
      const sent = inputs.some(owns);
      const to = (sent ? view.outputs.find((output) => !owns(output.address)) : view.outputs.find((output) => owns(output.address)))?.address ?? null;
      const height = view.status.finalized_cut?.height ?? null;
      const entry = { transaction: view.transaction_id, payload_hex: (view.payload_hex ?? "").toLowerCase(), sent, inputs, to, height, time: view.finalized_at_millis ?? null };
      observed.set(entry.transaction, entry);
      if (height !== null) {
        this.#frames.set(entry.transaction, entry);
      }
    }
    if (this.#frames.size > MAX_FRAMES) {
      this.#frames = new Map(kept([...this.#frames.values()], MAX_FRAMES).map((entry) => [entry.transaction, entry]));
    }
    const current = this.#decode(observed);
    if (!withoutHistory && !this.#scanned && typeof this.#client.address?.history === "function" && (this.#missing || (!current.length && activity.length >= limit))) {
      this.#recovery ??= this.#restore(signal).finally(() => { this.#recovery = undefined; });
      await this.#recovery;
      signal?.throwIfAborted();
      return this.cachedChats();
    }
    return current;
  }

  /** Decrypt imported frames locally, even when no history service is available. */
  cachedChats(): Chat[] {
    return this.#decode(this.#frames);
  }

  get historyIncomplete(): boolean {
    return this.#incomplete || this.#missing;
  }

  async #restore(signal?: AbortSignal): Promise<void> {
    const owns = (address: string) => this.#host.owns(address);
    const addresses = new Set<string>();
    for (const frame of this.#frames.values()) {
      if (frame.sent) {
        for (const input of frame.inputs) if (owns(input)) addresses.add(input);
      } else if (frame.to && owns(frame.to)) addresses.add(frame.to);
    }
    const primary = this.#host.primaryAddress?.();
    if (primary) addresses.add(primary);
    try {
      for await (const frame of recoverFrames({
        addresses: [...addresses], owns,
        known: (id) => this.#frames.has(id) || this.#checked.has(id) || !!this.#views.get(id),
        checked: (id) => this.#checked.add(id),
        history: (address, cursor) => this.#client.address.history(address, { limit: 256, cursor, signal }),
        transaction: (id) => this.#client.transactions.get(id, { signal }),
        active: () => !signal?.aborted,
        pause: () => new Promise((resolve) => setTimeout(resolve, 350)),
      })) {
        signal?.throwIfAborted();
        this.#frames.set(frame.transaction, frame);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (later(error)) throw error;
      this.#incomplete = true;
    }
    signal?.throwIfAborted();
    if (this.#frames.size > MAX_FRAMES) {
      this.#frames = new Map(kept([...this.#frames.values()], MAX_FRAMES).map((entry) => [entry.transaction, entry]));
    }
    this.#scanned = true;
  }

  #decode(observed: Map<string, Observed>): Chat[] {
    const built = JSON.parse(this.#host.root().messengerChats(JSON.stringify([...observed.values()]))) as {
      chats: WireChat[]; rejected?: { reason: string }[];
    };
    this.#missing = !!built.rejected?.some(({ reason }) => reason === "a message for an unknown chat" || reason === "an accept for an unknown request");
    this.#wire.clear();
    return built.chats.map((chat) => {
      this.#wire.set(chat.request, chat);
      return {
        request: chat.request,
        side: chat.side,
        peer: chat.peer,
        own: chat.own,
        peerId: chat.peer_id,
        chatId: chat.chat_id,
        state: chat.chat_id ? "open" : chat.side === "accepter" ? "request" : "waiting",
        messages: chat.messages.map((message) => ({
          transactionId: message.transaction,
          kind: message.kind,
          mine: message.mine,
          text: message.text !== null && isChatText(message.text) ? message.text : null,
          encrypted: message.encrypted,
          height: message.height,
          time: message.time,
        })),
      };
    });
  }

  /**
   * The finalized frames `chats` has seen, oldest first, for apps that keep chats beyond the activity a node
   * lists; at most `limit`, and past it messages give way before requests and accepts. Frames from others are
   * as private as the payloads they are: keep them sealed, and drop them when incoming payloads are turned off.
   */
  exportFrames(limit = MAX_FRAMES): MessengerFrame[] {
    return kept([...this.#frames.values()], limit).map((entry) => ({
      transactionId: entry.transaction,
      payloadHex: entry.payload_hex,
      sent: entry.sent,
      inputs: [...entry.inputs],
      to: entry.to,
      height: entry.height as number,
      time: entry.time,
    }));
  }

  /** Takes back frames from `exportFrames`; malformed ones are skipped. Returns how many were new. */
  importFrames(frames: readonly unknown[]): number {
    let added = 0;
    for (const value of Array.isArray(frames) ? frames : []) {
      const frame = cleanFrame(value);
      if (frame && !this.#frames.has(frame.transaction)) {
        this.#frames.set(frame.transaction, frame);
        added += 1;
      }
    }
    return added;
  }

  /** Opens a chat with `to`; the note goes out with this wallet's key and anyone can read it. */
  async start(to: string, note = ""): Promise<SentTransfer> {
    const frame = this.#host.root().messengerRequest(checked(note, MESSENGER_LIMITS.note, true));
    return this.#host.send(this.#client, { to, amount: 1n, payload: fromHex(frame) });
  }

  /** Accepts a request from `chats`; the transfer spends a coin of the address the request went to. */
  async accept(chat: Chat, text = ""): Promise<SentTransfer> {
    const wire = this.#chat(chat);
    if (wire.side !== "accepter" || wire.chat_id) {
      throw new TenraiWalletError("only a request this wallet received and has not accepted can be accepted", "invalid");
    }
    const requestHex = this.#views.get(wire.request)?.payload_hex ?? this.#frames.get(wire.request)?.payload_hex;
    if (!requestHex) {
      throw new TenraiWalletError("the request is not read yet; call chats first", "invalid");
    }
    const held = (await this.#host.outputs(this.#client,{address:wire.own})).filter((output) => output.address === wire.own);
    const coin = held.find((output) => output.transactionId === wire.request) ?? held[0];
    if (!coin) {
      throw new TenraiWalletError(`the answer has to spend a coin of ${wire.own}, where the request arrived, and that address holds none`, "insufficient");
    }
    const frame = this.#host.root().messengerAccept(wire.request, requestHex, checked(text, MESSENGER_LIMITS.accept, true));
    return this.#host.send(this.#client, {
      to: wire.peer,
      amount: 1n,
      payload: fromHex(frame),
      include: [{ transactionId: coin.transactionId, outputIndex: coin.outputIndex }],
    });
  }

  /** A message in an open chat; the accepter may also write right after its accept. */
  async send(chat: Chat, text: string): Promise<SentTransfer> {
    const wire = this.#chat(chat);
    if (wire.side === "requester" && !wire.chat_id) {
      throw new TenraiWalletError("the other side has not accepted this chat yet", "invalid");
    }
    const keys = JSON.stringify({ request: wire.request, side: wire.side, requester_key: wire.requester_key, capsule: wire.capsule });
    const frame = this.#host.root().messengerMessage(keys, checked(text, MESSENGER_LIMITS.text));
    return this.#host.send(this.#client, { to: wire.peer, amount: 1n, payload: fromHex(frame) });
  }

  #chat(chat: Chat): WireChat {
    const wire = this.#wire.get(chat?.request);
    if (!wire) {
      throw new TenraiWalletError("unknown chat; call chats first", "invalid");
    }
    return wire;
  }
}
