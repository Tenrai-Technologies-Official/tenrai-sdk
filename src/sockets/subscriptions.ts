import type { TenraiApiError } from "../errors.ts";
import type { ClientFrame, EventResyncReason, SocketEvent, SocketTopic, TopicEvents } from "../types/streams.ts";
import { addresses as checkAddresses, hash384 } from "../validate.ts";
import { invoke } from "./socket.ts";

const MAX_SUBSCRIPTIONS = 64;
const MAX_ADDRESSES_PER_SUBSCRIPTION = 64;
const MAX_ADDRESSES = 512;
const MAX_RESUBSCRIBE_MILLIS = 30_000;

export type SubscribeOptions<T extends SocketTopic> = {
  topic: T;
  onEvent: (event: TopicEvents[T]) => void;
  /** Events may have been missed, also after a reconnect; read the state again over HTTP. */
  onResync?: (reason: EventResyncReason) => void;
  /** The server refused the subscription for good; without it the socket's `error` event reports it. */
  onError?: (error: TenraiApiError) => void;
} & (T extends "transaction"
  ? { transactionId: string }
  : T extends "addresses"
    ? { addresses: string[] }
    : unknown);

export interface LiveSubscription {
  readonly topic: SocketTopic;
  close(): void;
}

interface Subscriber {
  onEvent: (event: SocketEvent) => void;
  onResync: ((reason: EventResyncReason) => void) | undefined;
  onError: ((error: TenraiApiError) => void) | undefined;
}

/** One subscription on the server; a node answers an equal subscribe with the same id. */
export interface Group {
  key: string;
  topic: SocketTopic;
  transactionId: string | undefined;
  addresses: string[] | undefined;
  subscribers: Set<Subscriber>;
  server: number | undefined;
  pending: number | undefined;
  retry: ReturnType<typeof setTimeout> | undefined;
  attempts: number;
  latest: SocketEvent | undefined;
}

/** What the socket lends its subscriptions. */
export interface Link {
  /** False while no socket is open. */
  send(frame: ClientFrame): boolean;
  /** A frame id whose answer comes back to `subscribed` or `refused`. */
  expect(group: Group, resync: boolean): number;
  forget(id: number): void;
  nextId(): number;
  report(error: TenraiApiError): void;
}

/** The subscriptions of one `/v1/ws` socket; equal ones share a group and one subscription on the server. */
export class Subscriptions {
  readonly #link: Link;
  readonly #groups = new Map<string, Group>();
  readonly #byServer = new Map<number, Group>();

  constructor(link: Link) {
    this.#link = link;
  }

  add<T extends SocketTopic>(options: SubscribeOptions<T>): LiveSubscription {
    const given = options as SubscribeOptions<T> & { transactionId?: string; addresses?: string[] };
    const transactionId =
      options.topic === "transaction" ? hash384(given.transactionId ?? "", "transactionId") : undefined;
    const addresses =
      options.topic === "addresses"
        ? [...new Set(checkAddresses(given.addresses ?? [], MAX_ADDRESSES_PER_SUBSCRIPTION))].sort()
        : undefined;
    const key = [options.topic, transactionId ?? "", ...(addresses ?? [])].join(" ");
    const group = this.#groups.get(key) ?? this.#create(key, options.topic, transactionId, addresses);
    const subscriber: Subscriber = {
      onEvent: options.onEvent as (event: SocketEvent) => void,
      onResync: options.onResync,
      onError: options.onError,
    };
    group.subscribers.add(subscriber);
    const latest = group.latest;
    if (latest !== undefined) {
      queueMicrotask(() => {
        if (group.subscribers.has(subscriber)) {
          invoke(subscriber.onEvent, latest);
        }
      });
    }
    return { topic: group.topic, close: () => this.#leave(group, subscriber) };
  }

  /** Subscribes every group the server does not hold, after the socket opened. */
  renew(reopened: boolean): void {
    for (const group of this.#groups.values()) {
      if (group.server === undefined && group.pending === undefined) {
        this.#subscribe(group, reopened);
      }
    }
  }

  /** The socket closed, and with it every subscription on the server. */
  reset(): void {
    this.#byServer.clear();
    for (const group of this.#groups.values()) {
      clearTimeout(group.retry);
      group.retry = undefined;
      group.server = undefined;
      group.pending = undefined;
      if (group.subscribers.size === 0) {
        this.#groups.delete(group.key);
      }
    }
  }

  clear(): void {
    this.reset();
    this.#groups.clear();
  }

  subscribed(group: Group, subscription: number, resync: boolean): void {
    group.pending = undefined;
    if (group.subscribers.size === 0 || this.#groups.get(group.key) !== group) {
      if (this.#groups.get(group.key) === group) {
        this.#groups.delete(group.key);
      }
      this.#link.send({ type: "unsubscribe", data: { id: this.#link.nextId(), subscription } });
      return;
    }
    group.server = subscription;
    group.attempts = 0;
    this.#byServer.set(subscription, group);
    if (resync) {
      this.#tell(group, "stream_restarted");
    }
  }

  refused(group: Group, error: TenraiApiError): void {
    group.pending = undefined;
    if (this.#groups.get(group.key) !== group) {
      return;
    }
    if (group.subscribers.size === 0) {
      this.#groups.delete(group.key);
      return;
    }
    if (error.retryable) {
      const delay = Math.min(MAX_RESUBSCRIBE_MILLIS, Math.max(error.retryAfterMillis ?? 0, 1_000 * 2 ** group.attempts));
      group.attempts += 1;
      group.retry = setTimeout(() => {
        group.retry = undefined;
        if (this.#groups.get(group.key) === group && group.server === undefined && group.pending === undefined) {
          this.#subscribe(group, true);
        }
      }, delay);
      return;
    }
    this.#groups.delete(group.key);
    let unheard = false;
    for (const subscriber of [...group.subscribers]) {
      if (subscriber.onError) {
        invoke(subscriber.onError, error);
      } else {
        unheard = true;
      }
    }
    if (unheard) {
      this.#link.report(error);
    }
  }

  notify(subscription: number, event: SocketEvent): void {
    const group = this.#byServer.get(subscription);
    if (!group) {
      return;
    }
    if (group.topic === "transaction") {
      group.latest = event;
    }
    for (const subscriber of [...group.subscribers]) {
      invoke(subscriber.onEvent, event);
    }
  }

  resync(subscription: number, reason: EventResyncReason): void {
    const group = this.#byServer.get(subscription);
    if (!group) {
      return;
    }
    this.#tell(group, reason);
    if (group.topic === "transaction") {
      // A node stops a transaction watch after a resync; a new subscribe starts one with the current status.
      this.#byServer.delete(subscription);
      group.server = undefined;
      this.#link.send({ type: "unsubscribe", data: { id: this.#link.nextId(), subscription } });
      this.#subscribe(group, false);
    }
  }

  #create(key: string, topic: SocketTopic, transactionId: string | undefined, addresses: string[] | undefined): Group {
    if (this.#groups.size >= MAX_SUBSCRIPTIONS) {
      throw new RangeError(`one socket holds at most ${MAX_SUBSCRIPTIONS} subscriptions`);
    }
    const watched = [...this.#groups.values()].reduce((total, group) => total + (group.addresses?.length ?? 0), 0);
    if (watched + (addresses?.length ?? 0) > MAX_ADDRESSES) {
      throw new RangeError(`one socket watches at most ${MAX_ADDRESSES} addresses`);
    }
    const group: Group = {
      key,
      topic,
      transactionId,
      addresses,
      subscribers: new Set(),
      server: undefined,
      pending: undefined,
      retry: undefined,
      attempts: 0,
      latest: undefined,
    };
    this.#groups.set(key, group);
    this.#subscribe(group, false);
    return group;
  }

  /** A group whose subscribe is unanswered stays until the answer, so an equal subscribe can still join it. */
  #leave(group: Group, subscriber: Subscriber): void {
    if (!group.subscribers.delete(subscriber) || group.subscribers.size > 0 || this.#groups.get(group.key) !== group) {
      return;
    }
    clearTimeout(group.retry);
    group.retry = undefined;
    if (group.server !== undefined) {
      this.#byServer.delete(group.server);
      this.#link.send({ type: "unsubscribe", data: { id: this.#link.nextId(), subscription: group.server } });
      this.#groups.delete(group.key);
    } else if (group.pending === undefined) {
      this.#groups.delete(group.key);
    }
  }

  #subscribe(group: Group, resync: boolean): void {
    const id = this.#link.expect(group, resync);
    const data: Extract<ClientFrame, { type: "subscribe" }>["data"] = { id, topic: group.topic };
    if (group.transactionId !== undefined) {
      data.transaction_id = group.transactionId;
    }
    if (group.addresses !== undefined) {
      data.addresses = group.addresses;
    }
    if (this.#link.send({ type: "subscribe", data })) {
      group.pending = id;
    } else {
      this.#link.forget(id);
    }
  }

  #tell(group: Group, reason: EventResyncReason): void {
    for (const subscriber of [...group.subscribers]) {
      if (subscriber.onResync) {
        invoke(subscriber.onResync, reason);
      }
    }
  }
}
