import type { ApiErrorCode, ApiErrorReason } from "./types/common.ts";

/** Base SDK error. Invalid arguments throw TypeError or RangeError before I/O. */
export class TenraiError extends Error {
  override name = "TenraiError";
}

/** HTTP or node API error. */
export class TenraiApiError extends TenraiError {
  override name = "TenraiApiError";
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly retryAfterMillis: number | undefined;
  /** Specific API reason, including `history_not_held` on a 404. */
  readonly reason: ApiErrorReason | undefined;

  constructor(status: number, code: ApiErrorCode, message: string, retryAfterMillis?: number, reason?: ApiErrorReason) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMillis = retryAfterMillis;
    this.reason = reason;
  }

  /** Whether the server reports a retryable status. */
  get retryable(): boolean {
    return this.code === "rate_limited" || this.code === "unavailable";
  }
}

/** The request failed before receiving a response. */
export class TenraiNetworkError extends TenraiError {
  override name = "TenraiNetworkError";
}

export class TenraiTimeoutError extends TenraiError {
  override name = "TenraiTimeoutError";
}

/** The response exceeds its size limit or has an invalid shape. */
export class TenraiResponseError extends TenraiError {
  override name = "TenraiResponseError";
}

/** The expected response signature is missing or invalid. */
export class TenraiSignatureError extends TenraiError {
  override name = "TenraiSignatureError";
}

export type WalletErrorCode =
  | "insufficient"
  | "compound-needed"
  | "fee-ceiling"
  | "fee-unsettled"
  | "too-heavy"
  | "too-many-outputs"
  | "wrong-network"
  | "invalid"
  | "rejected"
  | "unconfirmed"
  | "history-not-held";

export class TenraiWalletError extends TenraiError {
  override name = "TenraiWalletError";
  readonly code: WalletErrorCode;
  readonly details: Record<string, unknown>;

  constructor(message: string, code: WalletErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.details = details;
  }
}
