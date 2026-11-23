import type { TenraiClient } from "../client.ts";
import { TenraiWalletError } from "../errors.ts";
import type { CompoundOptions, SentTransfer } from "./types.ts";

/** One minute between checks unless the caller asks otherwise. */
const EVERY_MILLIS = 60_000;
const MIN_EVERY_MILLIS = 5_000;

/** What `autoCompound` needs from a wallet. */
export interface Compounding {
  compound(client: TenraiClient, options?: CompoundOptions): Promise<SentTransfer[]>;
}

export interface AutoCompoundOptions extends CompoundOptions {
  /** Compound an address once it holds more than this many outputs; at least 2. Needed unless `atLeast` is set. */
  above?: number;
  /** Time between two checks; one minute by default, at least five seconds. */
  everyMillis?: number;
  /** Called with the transfers of every round that sent something. */
  onSent?: (transfers: SentTransfer[]) => void;
  /** Called when a round fails; the next round runs anyway. */
  onError?: (error: unknown) => void;
}

/** Compounds in the background every `everyMillis` by `above` or `atLeast`; returns the function that stops it. */
export function autoCompound(wallet: Compounding, client: TenraiClient, options: AutoCompoundOptions): () => void {
  const { above, atLeast, everyMillis = EVERY_MILLIS, onSent, onError, ...fee } = options;
  if (atLeast === undefined ? above === undefined || !Number.isSafeInteger(above) || above < 2 : typeof atLeast !== "bigint" || atLeast <= 0n) {
    throw new TenraiWalletError("automatic compounding needs a limit of at least 2 outputs or a positive amount", "invalid");
  }
  if (!Number.isSafeInteger(everyMillis) || everyMillis < MIN_EVERY_MILLIS) {
    throw new TenraiWalletError(`automatic compounding checks at most every ${MIN_EVERY_MILLIS} ms`, "invalid");
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const round = async () => {
    try {
      const sent = await wallet.compound(client, atLeast === undefined ? { ...fee, above } : { ...fee, atLeast, ...(above === undefined ? {} : { above }) });
      if (sent.length > 0 && !stopped) {
        onSent?.(sent);
      }
    } catch (error) {
      if (!stopped) {
        onError?.(error);
      }
    }
    if (!stopped) {
      timer = setTimeout(round, everyMillis);
    }
  };
  timer = setTimeout(round, 0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
