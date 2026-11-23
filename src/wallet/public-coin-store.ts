/** Generation-scoped public coin cache. Trust absence only after a complete scan. */
export interface PublicCoin {
  address: string;
  transactionId: string;
  outputIndex: number;
  amount: bigint;
  height: number;
}
/** Lowercase 96-digit transaction ID followed by the eight hex digits of the output index. */
export type PublicCoinCursor = string;
export interface PublicAmountCursor { amount: bigint; key: PublicCoinCursor }
export interface PublicCoinPage { coins: PublicCoin[]; nextAfter: PublicCoinCursor | null }
export interface PublicLargestCoinPage { coins: PublicCoin[]; nextAfter: PublicAmountCursor | null }
export interface PublicCoinQuery { after?: PublicCoinCursor; limit?: number; address?: string }
export interface PublicLargestCoinQuery { after?: PublicAmountCursor; limit?: number; address?: string }
export interface PublicCoinStore {
  clearAddress(address: string): Promise<void>;
  putPage(rows: readonly PublicCoin[]): Promise<void>;
  removePage(keys: readonly PublicCoinCursor[]): Promise<void>;
  get(key: PublicCoinCursor): Promise<PublicCoin | null>;
  page(query?: PublicCoinQuery): Promise<PublicCoinPage>;
  /** Amount descending, then canonical outpoint ascending. */
  largestPage(query?: PublicLargestCoinQuery): Promise<PublicLargestCoinPage>;
  /** Drain started transactions before dropping this cache and releasing the lease. */
  close(): Promise<void>;
}
/** The row cap blocks scan completion until the cache is rebuilt. */
export interface PublicCoinStoreOptions { maxCoins?: number }
/** Dedicated disk cache capacity. */
export interface PublicCoinDiskOptions { maxCoins: number }
export type PublicCoinSqliteValue = string | number;
export interface PublicCoinSqliteStatement {
  run(...parameters: PublicCoinSqliteValue[]): unknown;
  get(...parameters: PublicCoinSqliteValue[]): Record<string, unknown> | undefined;
  all(...parameters: PublicCoinSqliteValue[]): Record<string, unknown>[];
}
/** SQLite connection owned by the cache. Use a dedicated file. */
export interface PublicCoinSqlite {
  exec(sql: string): unknown;
  prepare(sql: string): PublicCoinSqliteStatement;
  close(): void;
}

export const PUBLIC_COIN_PAGE = 256;
export const PUBLIC_COIN_U128_MAX = (1n << 128n) - 1n;
const HASH = /^[0-9a-f]{96}$/;
const KEY = /^[0-9a-f]{104}$/;
const ADDRESS = /^[a-z0-9]{1,128}$/;
const MAX_OPERATIONS = 8;

export function publicCoinScope(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || !/^[\x21-\x7e]+$/.test(value)) throw new Error("Invalid public coin cache scope.");
  return value;
}
export function publicCoinAddress(value: string): string {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw new Error("Invalid public coin address.");
  return value;
}
export function publicCoinKey(value: PublicCoinCursor): PublicCoinCursor {
  if (typeof value !== "string" || !KEY.test(value)) throw new Error("Invalid public coin cursor.");
  return value;
}
export function publicCoinAmount(value: bigint): bigint {
  if (typeof value !== "bigint" || value <= 0n || value > PUBLIC_COIN_U128_MAX) throw new Error("Invalid public coin amount.");
  return value;
}
export function publicCoin(row: PublicCoin): PublicCoin {
  if (!row || typeof row !== "object" || typeof row.transactionId !== "string" || !HASH.test(row.transactionId)
      || !Number.isSafeInteger(row.outputIndex) || row.outputIndex < 0 || row.outputIndex > 0xffff_ffff
      || !Number.isSafeInteger(row.height) || row.height < 0) throw new Error("Invalid public coin row.");
  return { address: publicCoinAddress(row.address), transactionId: row.transactionId, outputIndex: row.outputIndex,
    amount: publicCoinAmount(row.amount), height: row.height };
}
export function publicCoinCursor(row: PublicCoin): PublicCoinCursor {
  return row.transactionId + row.outputIndex.toString(16).padStart(8, "0");
}
export function publicCoinInverseAmount(amount: bigint): string {
  return (PUBLIC_COIN_U128_MAX - publicCoinAmount(amount)).toString(16).padStart(32, "0");
}
export function publicCoinRows(rows: readonly PublicCoin[]): PublicCoin[] {
  if (!Array.isArray(rows) || rows.length > PUBLIC_COIN_PAGE) throw new Error("A public coin write page exceeds 256 rows.");
  const result = rows.map(publicCoin);
  if (new Set(result.map(publicCoinCursor)).size !== result.length) throw new Error("A public coin page repeats an outpoint.");
  return result;
}
export function publicCoinKeys(keys: readonly PublicCoinCursor[]): PublicCoinCursor[] {
  if (!Array.isArray(keys) || keys.length > PUBLIC_COIN_PAGE) throw new Error("A public coin removal page exceeds 256 keys.");
  const result = keys.map(publicCoinKey);
  if (new Set(result).size !== result.length) throw new Error("A public coin removal page repeats an outpoint.");
  return result;
}
export function publicCoinQuery(query: PublicCoinQuery = {}): Required<Pick<PublicCoinQuery, "limit">> & Omit<PublicCoinQuery, "limit"> {
  const limit = query.limit ?? PUBLIC_COIN_PAGE;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PUBLIC_COIN_PAGE) throw new Error("Invalid public coin page limit.");
  return { limit, ...(query.after === undefined ? {} : { after: publicCoinKey(query.after) }),
    ...(query.address === undefined ? {} : { address: publicCoinAddress(query.address) }) };
}
export function publicLargestCoinQuery(query: PublicLargestCoinQuery = {}): PublicLargestCoinQuery & { limit: number } {
  const base = publicCoinQuery({ limit: query.limit, address: query.address });
  return { limit: base.limit, ...(base.address === undefined ? {} : { address: base.address }),
    ...(query.after === undefined ? {} : { after: { amount: publicCoinAmount(query.after.amount), key: publicCoinKey(query.after.key) } }) };
}
export function samePublicCoin(left: PublicCoin, right: PublicCoin): boolean {
  return left.address === right.address && left.transactionId === right.transactionId && left.outputIndex === right.outputIndex
    && left.amount === right.amount && left.height === right.height;
}

/** Serialize requests and hold ownership until outstanding writes settle. */
export class PublicCoinOperations {
  #tail: Promise<void> = Promise.resolve();
  #failed: unknown;
  #closing = false;
  #queued = 0;
  #closed?: Promise<void>;
  readonly #cleanup: () => Promise<void>;
  constructor(cleanup: () => Promise<void>) { this.#cleanup = cleanup; }
  assertOpen(): void {
    if (this.#closing) throw new Error("The public coin cache is closed.");
    if (this.#failed !== undefined) throw new Error("The public coin cache is incomplete; close it and perform a verified rescan.", { cause: this.#failed });
  }
  snapshot<T>(read: () => T): T {
    this.assertOpen();
    try { return read(); } catch (error) { this.fail(error); throw error; }
  }
  fail(error: unknown): void { this.#failed ??= error ?? new Error("The public coin cache failed."); }
  run<T>(work: () => Promise<T> | T): Promise<T> {
    this.assertOpen();
    if (this.#queued >= MAX_OPERATIONS) {
      const error = new Error("The bounded public coin cache queue is full.");
      this.fail(error); return Promise.reject(error);
    }
    this.#queued += 1;
    const result = this.#tail.then(async () => {
      if (this.#failed !== undefined) this.assertOpen();
      try { return await work(); } catch (error) { this.fail(error); throw error; }
    });
    const finished = result.finally(() => { this.#queued -= 1; });
    this.#tail = finished.then(() => {}, () => {});
    return finished;
  }
  close(): Promise<void> {
    if (this.#closed) return this.#closed;
    this.#closing = true;
    this.#closed = this.#tail.then(this.#cleanup);
    return this.#closed;
  }
}

export function publicCoinGeneration(): string {
  if (!globalThis.crypto?.getRandomValues) throw new Error("Secure randomness is unavailable for the public coin cache.");
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function publicCoinBudget(options: PublicCoinStoreOptions = {}): number {
  const maximum = options.maxCoins ?? 1_000_000;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > Number.MAX_SAFE_INTEGER) throw new Error("Invalid public coin cache row budget.");
  return maximum;
}
export function publicCoinCapacity(count: number, maximum: number): void {
  if (!Number.isSafeInteger(count) || count < 0 || count > maximum) throw new Error("The public coin cache row budget was exceeded; holdings remain incomplete until a verified rescan.");
}
