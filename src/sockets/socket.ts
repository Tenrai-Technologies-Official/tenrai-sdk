import { TenraiError, TenraiNetworkError, TenraiResponseError, TenraiTimeoutError } from "../errors.ts";

const CONNECT_TIMEOUT_MILLIS = 15_000;

export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocket;

export interface ReconnectOptions {
  /** First delay after a lost connection; it doubles up to `maxDelayMillis`, with jitter. */
  minDelayMillis?: number;
  maxDelayMillis?: number;
}

export interface CloseInfo {
  code: number;
  reason: string;
  /** Set while the socket will reconnect. */
  retryInMillis?: number;
}

export type Listener<Args extends unknown[]> = (...args: Args) => void;

/** What a caller's listener throws surfaces as an uncaught error and leaves the socket alone. */
export function invoke<Args extends unknown[]>(listener: Listener<Args>, ...args: Args): void {
  try {
    listener(...args);
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}

export class Emitter<Events extends Record<string, unknown[]>> {
  readonly #listeners = new Map<keyof Events, Set<Listener<never>>>();

  /** Returns a function that removes the listener. */
  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener as Listener<never>);
    return () => this.off(event, listener);
  }

  off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): void {
    this.#listeners.get(event)?.delete(listener as Listener<never>);
  }

  protected emit<K extends keyof Events>(event: K, ...args: Events[K]): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) {
      invoke(listener as Listener<Events[K]>, ...args);
    }
  }
}

export function webSocketConstructor(given: WebSocketConstructor | undefined): WebSocketConstructor {
  const found = given ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (typeof found !== "function") {
    throw new TenraiError("this runtime has no WebSocket; pass options.WebSocket, for example from the ws package");
  }
  return found;
}

export class Backoff {
  readonly #min: number;
  readonly #max: number;
  #attempt = 0;

  constructor(options: ReconnectOptions = {}) {
    this.#min = options.minDelayMillis ?? 500;
    this.#max = options.maxDelayMillis ?? 30_000;
    if (!(this.#min > 0 && this.#max >= this.#min)) {
      throw new RangeError("reconnect delays must be positive, with max at least min");
    }
  }

  next(): number {
    const ceiling = Math.min(this.#max, this.#min * 2 ** Math.min(this.#attempt, 30));
    this.#attempt += 1;
    return ceiling / 2 + (Math.random() * ceiling) / 2;
  }

  reset(): void {
    this.#attempt = 0;
  }
}

export interface ConnectionHandlers {
  opened(): void;
  message(text: string): void;
  /** False stops reconnecting. */
  closed(info: CloseInfo): boolean;
  failed(error: TenraiError): void;
}

export interface ConnectionOptions {
  factory: WebSocketConstructor;
  url: () => string;
  protocol: string;
  maxMessageChars: number;
  idleMillis: number;
  reconnect?: ReconnectOptions | undefined;
  /** Frames sent per second, in bursts of the same size; unset sends at once. */
  framesPerSecond?: number | undefined;
}

/** One WebSocket at a time, reopened after every loss until `stop`. */
export class Connection {
  readonly #options: ConnectionOptions;
  readonly #handlers: ConnectionHandlers;
  readonly #backoff: Backoff;
  readonly #outbox: Array<{ text: string; sent: (() => void) | undefined }> = [];
  #socket: WebSocket | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #opening: ReturnType<typeof setTimeout> | undefined;
  #pacer: ReturnType<typeof setTimeout> | undefined;
  #tokens = 0;
  #refilledAt = 0;
  #stopped = false;

  constructor(options: ConnectionOptions, handlers: ConnectionHandlers) {
    this.#options = options;
    this.#handlers = handlers;
    this.#backoff = new Backoff(options.reconnect);
  }

  get open(): boolean {
    return this.#socket?.readyState === 1;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  start(): void {
    if (this.#stopped || this.#socket) {
      return;
    }
    let socket: WebSocket;
    try {
      socket = new this.#options.factory(this.#options.url(), this.#options.protocol);
    } catch (error) {
      this.#handlers.failed(new TenraiNetworkError(`cannot open the socket: ${String(error)}`, { cause: error }));
      this.#schedule(1006, "");
      return;
    }
    this.#socket = socket;
    const opening = setTimeout(() => {
      if (this.#socket !== socket || this.#opening !== opening) return;
      this.#handlers.failed(new TenraiTimeoutError("the socket did not open in 15000 ms"));
      this.restart(4001, "opening timed out");
    }, CONNECT_TIMEOUT_MILLIS);
    this.#opening = opening;
    socket.onopen = () => {
      if (this.#socket !== socket) {
        return;
      }
      clearTimeout(this.#opening);
      this.#opening = undefined;
      if (socket.protocol !== this.#options.protocol) {
        this.#handlers.failed(new TenraiResponseError(`the server does not speak ${this.#options.protocol}`));
        this.restart(4002, "wrong subprotocol");
        return;
      }
      this.#tokens = this.#options.framesPerSecond ?? 0;
      this.#refilledAt = performance.now();
      this.#touch();
      this.#handlers.opened();
    };
    socket.onmessage = (event: MessageEvent) => {
      if (this.#socket !== socket) {
        return;
      }
      this.#touch();
      if (typeof event.data !== "string" || event.data.length > this.#options.maxMessageChars) {
        this.#handlers.failed(new TenraiResponseError("the server sent a frame this protocol does not allow"));
        this.restart(4003, "unexpected frame");
        return;
      }
      try {
        this.#handlers.message(event.data);
      } catch (error) {
        this.#handlers.failed(new TenraiResponseError(`the server sent a frame that does not fit ${this.#options.protocol}`, { cause: error }));
        this.restart(4003, "protocol error");
      }
    };
    socket.onclose = (event: CloseEvent) => {
      if (this.#socket !== socket) {
        return;
      }
      this.#detach();
      this.#schedule(event.code, event.reason);
    };
    socket.onerror = () => {
      if (this.#socket === socket) {
        this.#handlers.failed(new TenraiNetworkError("the socket connection failed"));
      }
    };
  }

  /** Keeps the delay short after a connection that worked. */
  settled(): void {
    this.#backoff.reset();
  }

  /** Queues the frame behind the pacing; false while no socket is open. */
  send(text: string, sent?: () => void): boolean {
    if (this.#socket?.readyState !== 1) {
      return false;
    }
    this.#outbox.push({ text, sent });
    this.#flush();
    return true;
  }

  /** Drops the current socket without waiting for its close handshake; the connection reopens it. */
  restart(code = 4000, reason = "restart"): void {
    const socket = this.#socket;
    if (!socket) {
      return;
    }
    this.#detach();
    socket.close(code, reason);
    this.#schedule(code, reason);
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    const socket = this.#socket;
    this.#detach();
    if (socket && socket.readyState <= 1) {
      socket.close(1000, "closed by the client");
    }
  }

  #detach(): void {
    this.#socket = undefined;
    this.#outbox.length = 0;
    clearTimeout(this.#idle);
    clearTimeout(this.#opening);
    clearTimeout(this.#pacer);
    this.#idle = undefined;
    this.#opening = undefined;
    this.#pacer = undefined;
  }

  #flush(): void {
    const socket = this.#socket;
    const rate = this.#options.framesPerSecond;
    if (socket?.readyState !== 1) {
      return;
    }
    if (rate !== undefined) {
      const now = performance.now();
      this.#tokens = Math.min(rate, this.#tokens + ((now - this.#refilledAt) * rate) / 1_000);
      this.#refilledAt = now;
    }
    for (let frame = this.#outbox[0]; frame !== undefined; frame = this.#outbox[0]) {
      if (rate !== undefined) {
        if (this.#tokens < 1) {
          this.#pacer ??= setTimeout(
            () => {
              this.#pacer = undefined;
              this.#flush();
            },
            Math.ceil(((1 - this.#tokens) * 1_000) / rate),
          );
          return;
        }
        this.#tokens -= 1;
      }
      this.#outbox.shift();
      socket.send(frame.text);
      if (this.#socket !== socket) return;
      frame.sent?.();
      if (this.#socket !== socket) return;
    }
  }

  #schedule(code: number, reason: string): void {
    const delay = this.#stopped ? undefined : this.#backoff.next();
    const again = this.#handlers.closed({ code, reason, ...(delay === undefined ? {} : { retryInMillis: delay }) });
    if (!again || this.#stopped || delay === undefined) {
      this.#stopped = true;
      return;
    }
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.start();
    }, delay);
  }

  #touch(): void {
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.restart(4001, "idle"), this.#options.idleMillis);
  }
}
