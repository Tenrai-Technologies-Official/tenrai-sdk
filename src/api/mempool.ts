import type { CallOptions, Transport } from "../http.ts";
import type { MempoolEntries, PendingPayments } from "../types/mempool.ts";
import type { MempoolInfo } from "../types/node.ts";
import { U16, addresses, limit } from "../validate.ts";
import { MAX_ADDRESS_BATCH } from "./address.ts";

export class MempoolApi {
  readonly #http: Transport;

  /** @internal */
  constructor(http: Transport) {
    this.#http = http;
  }

  /** `GET /v1/mempool`: size and limits of the transaction pool. */
  info(options?: CallOptions): Promise<MempoolInfo> {
    return this.#http.get("/v1/mempool", undefined, options);
  }

  /** `GET /v1/mempool/transactions`: pooled transactions in the pool's priority order. */
  transactions(options: CallOptions & { limit?: number } = {}): Promise<MempoolEntries> {
    return this.#http.get("/v1/mempool/transactions", { limit: limit(options.limit, U16) }, options);
  }

  /** `POST /v1/mempool/pending`: payments to these addresses still in the pool. Pending, never part of a balance. */
  pending(owners: readonly string[], options?: CallOptions): Promise<PendingPayments> {
    return this.#http.post(
      "/v1/mempool/pending",
      { api_version: 1, addresses: addresses(owners, MAX_ADDRESS_BATCH) },
      undefined,
      options,
    );
  }
}
