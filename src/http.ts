import {
  TenraiApiError,
  TenraiNetworkError,
  TenraiResponseError,
  TenraiTimeoutError,
} from "./errors.ts";
import { Lane } from "./limit.ts";
import type { ApiErrorCode, ApiErrorDocument, ApiErrorReason } from "./types/common.ts";
import type { NodeIdentity } from "./types/node.ts";

export const DEFAULT_URL = "https://api.tenrai-technologies.org";
export const NONCE_HEADER = "x-tenrai-request-nonce";
export const SIGNATURE_HEADER = "x-tenrai-signature";

const DEFAULT_TIMEOUT_MILLIS = 15_000;
const DEFAULT_RETRIES = 2;
// Back off after a busy or rate-limited response.
const DEFAULT_BUSY_RETRIES = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_RETRY_DELAY_MILLIS = 30_000;
const MAX_RESPONSE_CHUNKS = 4_096;
// Tenrai API read defaults.
const API_REQUESTS_PER_SECOND = 10;
const API_MAX_CONCURRENT = 4;
// Tenrai API submission defaults.
const API_SUBMISSIONS_PER_SECOND = 2;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Rate-limit profile for a gateway or a node. */
export type Target = "api" | "node";

/** Request and response fields covered by the signature. */
export interface SignedExchange {
  method: string;
  target: string;
  requestBody: Uint8Array;
  status: number;
  responseBody: Uint8Array;
  headers: Headers;
  nonce: string;
}

/** Verifier for signed responses. See `signedResponses`. */
export interface ResponseVerifier {
  prepare?(readIdentity: () => Promise<NodeIdentity>): Promise<void>;
  verify(exchange: SignedExchange): void | Promise<void>;
}

export interface TransportOptions {
  /** Node or gateway base URL; defaults to https://api.tenrai-technologies.org. */
  url?: string | URL;
  /** Controls request limits. Defaults to `api`. */
  target?: Target;
  fetch?: typeof fetch;
  /** Per-request timeout. Defaults to 15,000 ms. */
  timeoutMillis?: number;
  /** Retries for reads after network errors, timeouts, 429 or 503. */
  retries?: number;
  headers?: Record<string, string>;
  /** Maximum response size. Defaults to 32 MiB. */
  maxResponseBytes?: number;
  verify?: ResponseVerifier;
  /** Request rate with a burst of twice the rate. Zero disables it. */
  requestsPerSecond?: number;
  /** Concurrent request cap. Defaults to four for `api`, unlimited for `node`. */
  maxConcurrent?: number;
}

export interface CallOptions {
  signal?: AbortSignal;
  /** Serve this request ahead of waiting reads within the same limits. */
  priority?: boolean;
  /** Override the request timeout for this call. */
  timeoutMillis?: number;
  /** Response byte limit for this call, within the client cap. */
  maxResponseBytes?: number;
}

export type Query = Record<string, string | number | undefined>;

interface Request {
  method: "GET" | "POST";
  path: string;
  query?: Query | undefined;
  body?: unknown;
  /** Submission retries require an explicit 429 or 503 response. */
  repeat: "reads" | "refusals";
  signal?: AbortSignal | undefined;
  priority?: boolean | undefined;
  timeoutMillis?: number | undefined;
  maxResponseBytes?: number | undefined;
  text?: boolean;
  unsigned?: boolean;
}

function callLimits(options: CallOptions | undefined): Pick<Request, "signal" | "priority" | "timeoutMillis" | "maxResponseBytes"> {
  return { signal: options?.signal, priority: options?.priority, timeoutMillis: options?.timeoutMillis, maxResponseBytes: options?.maxResponseBytes };
}

export class Transport {
  readonly base: URL;
  readonly target: Target;
  readonly #prefix: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMillis: number;
  readonly #retries: number;
  readonly #busyRetries: number;
  readonly #headers: Record<string, string>;
  readonly #maxResponseBytes: number;
  readonly #verifier: ResponseVerifier | undefined;
  readonly #reads: Lane;
  readonly #submissions: Lane;
  #prepared: Promise<void> | undefined;

  constructor(options: TransportOptions = {}) {
    const base = new URL(options.url ?? DEFAULT_URL);
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      throw new TypeError("the node URL must use http or https");
    }
    if (base.username || base.password || base.search || base.hash) {
      throw new TypeError("the node URL must not carry credentials, a query or a fragment");
    }
    const fetcher = options.fetch ?? globalThis.fetch;
    if (typeof fetcher !== "function") {
      throw new TypeError("this runtime has no fetch; pass options.fetch");
    }
    this.base = base;
    this.#prefix = base.pathname.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMillis = positive(options.timeoutMillis, DEFAULT_TIMEOUT_MILLIS, "timeoutMillis");
    this.#retries = options.retries ?? DEFAULT_RETRIES;
    this.#busyRetries = options.retries ?? DEFAULT_BUSY_RETRIES;
    if (!Number.isSafeInteger(this.#retries) || this.#retries < 0) {
      throw new RangeError("retries must be a whole number");
    }
    this.#headers = { ...options.headers };
    this.#maxResponseBytes = positive(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, "maxResponseBytes");
    this.#verifier = options.verify;
    this.target = options.target ?? "api";
    if (this.target !== "api" && this.target !== "node") {
      throw new TypeError('target must be "api" or "node"');
    }
    const api = this.target === "api";
    const perSecond = options.requestsPerSecond ?? (api ? API_REQUESTS_PER_SECOND : 0);
    if (!Number.isFinite(perSecond) || perSecond < 0) {
      throw new RangeError("requestsPerSecond must be 0 or more");
    }
    const concurrent = options.maxConcurrent ?? (api ? API_MAX_CONCURRENT : Infinity);
    if (!(Number.isSafeInteger(concurrent) || concurrent === Infinity) || concurrent < 1) {
      throw new RangeError("maxConcurrent must be a whole number from 1");
    }
    this.#reads = new Lane(concurrent, perSecond, perSecond * 2);
    this.#submissions = api
      ? new Lane(1, API_SUBMISSIONS_PER_SECOND, API_SUBMISSIONS_PER_SECOND)
      : new Lane(concurrent, perSecond, perSecond * 2);
  }

  url(path: string, query?: Query): URL {
    const url = new URL(this.base.href);
    url.pathname = this.#prefix + path;
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) {
        url.searchParams.append(key, String(value));
      }
    }
    return url;
  }

  socketUrl(path: string, query?: Query): string {
    const url = this.url(path, query);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.href;
  }

  get<T>(path: string, query?: Query, options?: CallOptions): Promise<T> {
    return this.send<T>({ method: "GET", path, query, repeat: "reads", ...callLimits(options) });
  }

  post<T>(path: string, body: unknown, query?: Query, options?: CallOptions): Promise<T> {
    return this.send<T>({ method: "POST", path, query, body, repeat: "reads", ...callLimits(options) });
  }

  submit<T>(path: string, body: unknown, options?: CallOptions): Promise<T> {
    return this.send<T>({ method: "POST", path, body, repeat: "refusals", ...callLimits(options) });
  }

  text(path: string, options?: CallOptions): Promise<string> {
    return this.send<string>({ method: "GET", path, repeat: "reads", ...callLimits(options), text: true });
  }

  async send<T>(request: Request): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#once<T>(request);
      } catch (error) {
        const delay = this.#retryDelay(error, request, attempt);
        if (delay === undefined) {
          throw error;
        }
        await sleep(delay, request.signal);
      }
    }
  }

  #retryDelay(error: unknown, request: Request, attempt: number): number | undefined {
    if (request.signal?.aborted) {
      return undefined;
    }
    const backoff = Math.min(250 * 2 ** attempt, 5_000) * (0.5 + Math.random() / 2);
    if (error instanceof TenraiApiError) {
      const refused = error.status === 429 || error.status === 503;
      if (!error.retryable || (request.repeat === "refusals" && !refused) || attempt >= (refused ? this.#busyRetries : this.#retries)) {
        return undefined;
      }
      if (error.status === 429) {
        return 0;
      }
      const asked = error.retryAfterMillis === undefined ? backoff : error.retryAfterMillis * (refused ? attempt + 1 : 1);
      return Math.min(asked, MAX_RETRY_DELAY_MILLIS);
    }
    const lost = error instanceof TenraiNetworkError || error instanceof TenraiTimeoutError;
    return lost && request.repeat === "reads" && attempt < this.#retries ? backoff : undefined;
  }

  async #once<T>(request: Request): Promise<T> {
    const maximum = Math.min(this.#maxResponseBytes,
      positive(request.maxResponseBytes, this.#maxResponseBytes, "maxResponseBytes"));
    const limit = positive(request.timeoutMillis, this.#timeoutMillis, "timeoutMillis");
    const url = this.url(request.path, request.query);
    const target = url.pathname.slice(this.#prefix.length) + url.search;
    const body = request.body === undefined ? new Uint8Array() : encoder.encode(JSON.stringify(request.body));
    const headers = new Headers(this.#headers);
    headers.set("accept", request.text ? "text/plain" : "application/json");
    if (request.body !== undefined) {
      headers.set("content-type", "application/json");
    }
    const verifier = request.unsigned ? undefined : this.#verifier;
    const timeout = AbortSignal.timeout(limit);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const interrupted = () => request.signal?.aborted ? request.signal.reason : new TenraiTimeoutError(`${request.method} ${target} took longer than ${limit} ms`);
    if (signal.aborted) throw interrupted();
    let nonce = "";
    if (verifier) {
      // Let this caller cancel without cancelling the shared identity request.
      await untilAborted(this.#prepare(verifier), signal, interrupted);
      nonce = randomNonce();
      headers.set(NONCE_HEADER, nonce);
    }
    const lane = request.repeat === "refusals" ? this.#submissions : this.#reads;
    const release = await lane.enter(signal, request.priority).catch((error: unknown) => { if (signal.aborted) throw interrupted(); throw error; });
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await this.#fetch(url, {
        method: request.method,
        headers,
        body: request.body === undefined ? null : body,
        signal,
        redirect: "error",
      });
      bytes = await untilAborted(readBody(response, maximum, signal), signal, interrupted);
      if (response.status === 429) {
        lane.refused(apiError(response, bytes).retryAfterMillis ?? 1_000);
      }
    } catch (error) {
      if (request.signal?.aborted) {
        throw request.signal.reason;
      }
      if (timeout.aborted) {
        throw new TenraiTimeoutError(`${request.method} ${target} took longer than ${limit} ms`);
      }
      if (error instanceof TenraiResponseError) {
        throw error;
      }
      throw new TenraiNetworkError(`${request.method} ${target} failed: ${describe(error)}`, { cause: error });
    } finally {
      release();
    }
    if (verifier && (response.ok || response.headers.has(SIGNATURE_HEADER))) {
      await untilAborted(Promise.resolve(verifier.verify({
        method: request.method,
        target,
        requestBody: body,
        status: response.status,
        responseBody: bytes,
        headers: response.headers,
        nonce,
      })), signal, interrupted);
    }
    if (!response.ok) {
      throw apiError(response, bytes);
    }
    if (request.text) {
      return decoder.decode(bytes) as T;
    }
    try {
      return JSON.parse(decoder.decode(bytes)) as T;
    } catch {
      throw new TenraiResponseError(`${request.method} ${target} did not answer with JSON`);
    }
  }

  #prepare(verifier: ResponseVerifier): Promise<void> {
    if (!verifier.prepare) {
      return Promise.resolve();
    }
    this.#prepared ??= verifier
      .prepare(() => this.send<NodeIdentity>({ method: "GET", path: "/v1/node/identity", repeat: "reads", unsigned: true }))
      .catch((error: unknown) => {
        this.#prepared = undefined;
        throw error;
      });
    return this.#prepared;
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal, reason: () => unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(reason()); };
    signal.addEventListener("abort", abort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
  });
}

async function readBody(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > limit) {
    void response.body?.cancel().catch(() => {});
    throw new TenraiResponseError(`the answer is larger than ${limit} bytes`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw new TenraiResponseError(`the answer is larger than ${limit} bytes`);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || chunks.length >= MAX_RESPONSE_CHUNKS) throw new TenraiResponseError("the answer has too many or invalid stream chunks");
      total += value.byteLength;
      if (total > limit) throw new TenraiResponseError(`the answer is larger than ${limit} bytes`);
      chunks.push(value);
    }
    complete = true;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function apiError(response: Response, bytes: Uint8Array): TenraiApiError {
  const retryAfter = retryAfterHeader(response.headers.get("retry-after"));
  let document: unknown;
  try {
    document = JSON.parse(decoder.decode(bytes));
  } catch {
    document = undefined;
  }
  const text = decoder.decode(bytes.subarray(0, 200)).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return errorFrom(response.status, document, text, retryAfter);
}

/** Decode an API error from an HTTP or WebSocket response. */
export function errorFrom(status: number, document: unknown, text = "", retryAfterMillis?: number): TenraiApiError {
  if (isErrorDocument(document)) {
    const retry = document.retry_after_millis ?? retryAfterMillis;
    return new TenraiApiError(status, document.code, document.message, retry, reasonOf(status, document.reason));
  }
  return new TenraiApiError(status, statusCode(status), text || `HTTP ${status}`, retryAfterMillis);
}

const REASONS: readonly unknown[] = ["already_pooled", "input_pooled", "input_missing", "note_pooled", "note_spent", "already_registered"] satisfies ApiErrorReason[];

/** Accept known reasons only on the statuses where they apply. */
function reasonOf(status: number, value: unknown): ApiErrorReason | undefined {
  if (status === 404 && value === "history_not_held") return "history_not_held";
  return status === 409 && REASONS.includes(value) ? (value as ApiErrorReason) : undefined;
}

function isErrorDocument(value: unknown): value is ApiErrorDocument {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const document = value as Record<string, unknown>;
  return typeof document["code"] === "string" && typeof document["message"] === "string";
}

function statusCode(status: number): ApiErrorCode {
  switch (status) {
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 429:
      return "rate_limited";
    case 502:
    case 503:
    case 504:
      return "unavailable";
    default:
      return status < 500 ? "invalid_request" : "internal";
  }
}

function retryAfterHeader(value: string | null): number | undefined {
  const seconds = Number(value);
  return value && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
}

function randomNonce(): string {
  const nonce = new Uint8Array(32);
  do {
    crypto.getRandomValues(nonce);
  } while (nonce.every((byte) => byte === 0));
  return Array.from(nonce, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function positive(value: number | undefined, fallback: number, name: string): number {
  const chosen = value ?? fallback;
  if (!Number.isFinite(chosen) || chosen <= 0) {
    throw new RangeError(`${name} must be positive`);
  }
  return chosen;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}

export function sleep(millis: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, millis);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
