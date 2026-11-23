import { TenraiResponseError, type TenraiError } from "../errors.ts";
import type { Transport } from "../http.ts";
import type { TransactionStatusFrame } from "../types/streams.ts";
import type { TransactionStatus } from "../types/transaction.ts";
import { hash384 } from "../validate.ts";
import { type CloseInfo, Connection, Emitter, type ReconnectOptions, type WebSocketConstructor } from "./socket.ts";

export const TRANSACTION_STATUS_PROTOCOL = "tenrai.transaction-status.v1";
const MAX_STATUS_CHARS = 64 * 1024;

/** The node's rule: finalized, or failed for good in a finalized cut. */
export function isFinal(status: TransactionStatus): boolean {
  if (status.lifecycle === "finalized") {
    return true;
  }
  return (
    status.lifecycle === "failed" &&
    status.finalized_cut !== null &&
    (status.failure === "conflict" || status.failure === "expired")
  );
}

export interface StatusStreamOptions {
  reconnect?: ReconnectOptions;
  idleTimeoutMillis?: number;
}

export type StatusStreamEvents = {
  status: [TransactionStatus];
  final: [TransactionStatus];
  open: [];
  close: [CloseInfo];
  error: [TenraiError];
};

/** One transaction's status until it is final; a new snapshot follows every reconnect. */
export class StatusStream extends Emitter<StatusStreamEvents> {
  readonly #connection: Connection;
  #latest: TransactionStatus | undefined;

  /** @internal */
  constructor(http: Transport, factory: WebSocketConstructor, transactionId: string, options: StatusStreamOptions = {}) {
    super();
    const id = hash384(transactionId, "transactionId");
    this.#connection = new Connection(
      {
        factory,
        url: () => http.socketUrl(`/v1/transactions/${id}/status/stream`),
        protocol: TRANSACTION_STATUS_PROTOCOL,
        maxMessageChars: MAX_STATUS_CHARS,
        idleMillis: options.idleTimeoutMillis ?? 90_000,
        reconnect: options.reconnect,
      },
      {
        opened: () => this.emit("open"),
        message: (text) => this.#receive(text),
        closed: (info) => {
          const final = this.#latest !== undefined && isFinal(this.#latest);
          this.emit("close", final ? { code: info.code, reason: info.reason } : info);
          return !final;
        },
        failed: (error) => this.emit("error", error),
      },
    );
    queueMicrotask(() => this.#connection.start());
  }

  /** The last status received. */
  get latest(): TransactionStatus | undefined {
    return this.#latest;
  }

  close(): void {
    this.#connection.stop();
  }

  #receive(text: string): void {
    const frame = JSON.parse(text) as TransactionStatusFrame;
    if (frame.type === "resync_required") {
      return;
    }
    if (frame.type !== "snapshot" && frame.type !== "update") {
      throw new TenraiResponseError("the status stream sent an unknown frame");
    }
    this.#latest = frame.data;
    this.#connection.settled();
    this.emit("status", frame.data);
    if (isFinal(frame.data)) {
      this.emit("final", frame.data);
      this.#connection.stop();
    }
  }
}
