import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Messenger, type MessengerHost } from "../src/wallet/messenger.ts";
import { isChatText, isMessengerPayload, payloadText } from "../src/wallet/payload.ts";
import { protocolBindings } from "../src/wallet/runtime.ts";
import { TenraiApiError } from "../src/errors.ts";
import type { SendRequest } from "../src/wallet/types.ts";
import type { TenraiClient } from "../src/client.ts";
import type { TransactionView } from "../src/types/transaction.ts";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/messenger-v1.json", import.meta.url), "utf8"));
const wasm = await protocolBindings();
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const root = (byte: string) => new wasm.WalletRoot(Uint8Array.from(byte.match(/../g) ?? [], (pair) => parseInt(pair, 16)), "");

/** One side of a chat: what it owns, the transactions the node serves and what it sends. */
function side(entropy: string, own: string[], views: Map<string, TransactionView>, get = async (id: string) => views.get(id)) {
  const sent: SendRequest[] = [];
  const outputs: { address: string; transactionId: string; outputIndex: number; amount: bigint; height: number }[] = [];
  const walletRoot = root(entropy);
  const host: MessengerHost = {
    root: () => walletRoot,
    owns: (address) => own.includes(address),
    activity: async () => [...views.values()].map((view) => ({ transactionId: view.transaction_id, height: 1, received: 1n, spent: 0n, sources: ["regular"] })),
    outputs: async () => outputs,
    send: async (_client, request) => {
      sent.push(request);
      return { transactionId: "ff".repeat(48) } as never;
    },
  };
  const client = { transactions: { get } } as unknown as TenraiClient;
  return { messenger: new Messenger(host, client), sent, outputs };
}

function view(transaction: string, payloadHex: string, from: string, to: string, height: number): TransactionView {
  return {
    transaction_id: transaction,
    payload_hex: payloadHex,
    inputs: [{ transaction_id: "00".repeat(48), output_index: 0, spends: { address: from, lock: "", amount: "5" } }],
    outputs: [{ index: 0, amount: "1", address: to, lock: "" }],
    status: { lifecycle: "finalized", finalized_cut: { height } },
    finalized_at_millis: 1_000 + height,
  } as unknown as TransactionView;
}

test("both wallets of the Rust vectors read the same chat with the texts it carries", async () => {
  const views = new Map(vectors.frames.map((frame: { transaction: string; payload_hex: string; from: string; to: string }, index: number) => [frame.transaction, view(frame.transaction, frame.payload_hex, frame.from, frame.to, 10 + index)]));
  const alice = side(vectors.alice.entropy, ["alice"], views as Map<string, TransactionView>);
  const bob = side(vectors.bob.entropy, ["bob"], views as Map<string, TransactionView>);
  assert.equal(alice.messenger.id(), vectors.alice.messenger_id);
  const [aliceChat] = await alice.messenger.chats();
  const [bobChat] = await bob.messenger.chats();
  const texts = vectors.frames.map((frame: { text: string }) => frame.text);
  assert.deepEqual(aliceChat?.messages.map((message) => message.text), texts);
  assert.deepEqual(bobChat?.messages.map((message) => message.text), texts);
  assert.equal(aliceChat?.chatId, vectors.chat_id);
  assert.equal(bobChat?.peerId, vectors.alice.messenger_id);
  assert.deepEqual(aliceChat?.messages.map((message) => message.mine), [true, false, true, false]);
});

test("a busy node fails the read, and the next call asks only for what is missing", async () => {
  const views = new Map(vectors.frames.map((frame: { transaction: string; payload_hex: string; from: string; to: string }, index: number) => [frame.transaction, view(frame.transaction, frame.payload_hex, frame.from, frame.to, 10 + index)]));
  const asked: string[] = [];
  let busy = true;
  const alice = side(vectors.alice.entropy, ["alice"], views as Map<string, TransactionView>, async (id: string) => {
    asked.push(id);
    if (id === vectors.frames[2].transaction && busy) {
      throw new TenraiApiError(503, "unavailable", "the node is busy");
    }
    if (id === "dd".repeat(48)) {
      throw new TenraiApiError(404, "not_found", "unknown transaction");
    }
    return (views as Map<string, TransactionView>).get(id);
  });
  views.set("dd".repeat(48), view("dd".repeat(48), "", "alice", "bob", 9));
  await assert.rejects(() => alice.messenger.chats(), /busy/);
  busy = false;
  asked.length = 0;
  const [chat] = await alice.messenger.chats();
  assert.deepEqual(asked, [vectors.frames[2].transaction], "neither what was read nor what the node lacks is asked again");
  assert.equal(chat?.messages.length, 4);
});

test("exported frames rebuild a chat the node no longer lists, and past a limit messages give way first", async () => {
  type Frame = { transaction: string; payload_hex: string; from: string; to: string; text: string };
  const views = new Map(vectors.frames.map((frame: Frame, index: number) => [frame.transaction, view(frame.transaction, frame.payload_hex, frame.from, frame.to, 10 + index)]));
  const first = side(vectors.alice.entropy, ["alice"], views as Map<string, TransactionView>);
  await first.messenger.chats();
  const kept = first.messenger.exportFrames();
  assert.deepEqual(kept.map((frame) => frame.height), [10, 11, 12, 13]);

  const later = side(vectors.alice.entropy, ["alice"], new Map());
  const broken = [{ ...kept[0], transactionId: "zz" }, null, { ...kept[1], payloadHex: "00" }, { ...kept[2], height: -1 }];
  assert.equal(later.messenger.importFrames([...kept, ...broken]), 4);
  assert.equal(later.messenger.importFrames(kept), 0);
  const [chat] = await later.messenger.chats();
  assert.deepEqual(chat?.messages.map((message) => message.text), vectors.frames.map((frame: Frame) => frame.text));
  assert.deepEqual(chat?.messages.map((message) => message.mine), [true, false, true, false]);
  assert.deepEqual(later.messenger.exportFrames(3).map((frame) => frame.payloadHex.slice(10, 12)), ["01", "02", "03"]);
  assert.equal(later.messenger.exportFrames(3)[2]?.height, 13, "the newest message stays");
});

test("a request, an accept that spends the requested address's coin and messages both ways", async () => {
  const views = new Map<string, TransactionView>();
  const alice = side(vectors.alice.entropy, ["alice-1"], views);
  const bob = side(vectors.bob.entropy, ["bob-1"], views);
  await alice.messenger.start("bob-1", "Hi");
  const request = alice.sent[0]!;
  assert.equal((request as { amount: bigint }).amount, 1n);
  assert.ok(isMessengerPayload(request.payload as Uint8Array));
  views.set("a1".repeat(48), view("a1".repeat(48), hex(request.payload as Uint8Array), "alice-1", "bob-1", 20));

  const [incoming] = await bob.messenger.chats();
  assert.equal(incoming?.state, "request");
  await assert.rejects(() => bob.messenger.accept(incoming!, "Hello"), /holds none/);
  bob.outputs.push({ address: "bob-1", transactionId: "a1".repeat(48), outputIndex: 0, amount: 1n, height: 20 });
  await bob.messenger.accept(incoming!, "Hello");
  const accept = bob.sent[0]!;
  assert.deepEqual(accept.include, [{ transactionId: "a1".repeat(48), outputIndex: 0 }]);
  views.set("b1".repeat(48), view("b1".repeat(48), hex(accept.payload as Uint8Array), "bob-1", "alice-1", 21));

  const [open] = await alice.messenger.chats();
  assert.equal(open?.state, "open");
  await alice.messenger.send(open!, "two\nlines \u{1f469}‍\u{1f4bb}");
  views.set("a2".repeat(48), view("a2".repeat(48), hex(alice.sent[1]!.payload as Uint8Array), "alice-1", "bob-1", 22));
  const [bobView] = await bob.messenger.chats();
  assert.deepEqual(bobView?.messages.map((message) => [message.text, message.mine]), [["Hi", false], ["Hello", true], ["two\nlines \u{1f469}‍\u{1f4bb}", false]]);
  await assert.rejects(() => alice.messenger.send(open!, "pay‮pal"), /control, direction or invisible/);
  await assert.rejects(() => alice.messenger.send(open!, "x".repeat(971)), /longer than 970/);
});

test("chat frames are never payload text, and the chat rule allows only plain line breaks", () => {
  assert.equal(payloadText("0054524d0103aabb"), null);
  assert.equal(isMessengerPayload("0054524D0103"), true);
  assert.equal(isMessengerPayload(new Uint8Array([0, 0x54, 0x52, 0x50, 1])), false);
  assert.equal(isChatText("one\ntwo\n\nthree"), true);
  for (const text of ["a\n\n\n\nb", "carriage\rreturn", "line separator", "pay‍pal"]) {
    assert.equal(isChatText(text), false, JSON.stringify(text));
  }
  assert.equal(isChatText("ok \u{1f469}\u{1f3fd}‍\u{1f4bb}"), true);
});

test("restores older encrypted frames independently of the activity page and reopens them offline", async () => {
  const local = "trai1" + "q".repeat(75), peer = "trai1" + "p".repeat(75);
  const items = (vectors.frames as { transaction: string; payload_hex: string; from: string; text: string }[]).map((frame, i) => {
    const sent = frame.from === "alice";
    const tx = view(frame.transaction, frame.payload_hex, sent ? local : peer, sent ? peer : local, 10 + i);
    tx.status.transaction_id = frame.transaction;
    return tx;
  });
  const calls: string[] = [];
  const host = {
    root: () => walletRoot, owns: (address: string) => address === local,
    activity: async () => [{ transactionId: items[3]!.transaction_id, height: 13, received: 1n, spent: 0n, sources: ["regular" as const] }],
    outputs: async () => [], send: async () => { throw Error("unexpected send"); },
  };
  const walletRoot = root(vectors.alice.entropy);
  const client = {
    address: { history: async (owner: string) => ({
      address: owner, indexed_height: 20, next_cursor: null,
      events: items.map((item, i) => ({ kind: i % 2 ? "received" : "spent", amount: "1", source: "regular",
        finalized_height: 10 + i, transaction_id: item.transaction_id, outpoint: { transaction_id: item.transaction_id },
      })).reverse(),
    }) },
    transactions: { get: async (id: string) => { calls.push(id); return items.find((entry) => entry.transaction_id === id); } },
  } as unknown as TenraiClient;
  const messenger = new Messenger(host, client);
  const expected = vectors.frames.map((frame: { text: string }) => frame.text);
  const texts = (chat: { messages: readonly { text: string | null }[] }) => chat.messages.map((entry) => entry.text);
  assert.deepEqual(texts((await messenger.chats())[0]!), expected);
  assert.equal(calls.length, 4);
  const restored = new Messenger(host, {} as TenraiClient);
  restored.importFrames(messenger.exportFrames());
  assert.deepEqual(texts(restored.cachedChats()[0]!), expected);
  assert.deepEqual(texts((await restored.chats())[0]!), expected);
  assert.equal(calls.length, 4);
  const pages: bigint[] = [];
  const offline = new Messenger({
    ...host, activity: async () => { throw Error("index disabled"); },
    cachedAmounts: async (after) => {
      pages.push(after.amount);
      const first = after.amount === 2n;
      return {
        coins: [{ address: local, outputIndex: 0, transactionId: items[first ? 1 : 3]!.transaction_id, amount: 1n, height: first ? 11 : 13 }],
        nextAfter: first ? { amount: 1n, key: "3".repeat(104) } : null,
      };
    },
  }, { transactions: client.transactions } as TenraiClient);
  offline.importFrames(messenger.exportFrames().slice(0, 3));
  assert.deepEqual(texts((await offline.chats({ historyUnavailable: true }))[0]!), expected);
  assert.deepEqual(pages, [2n, 1n]);
  await offline.chats({ historyUnavailable: true });
  assert.deepEqual(calls.slice(4), [items[3]!.transaction_id]);
});
