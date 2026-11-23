import { TenraiError } from "../errors.ts";
import { PROVER_FILES } from "./prover-pins.ts";

const NODE_CHILD_PROCESS = "node:child_process";
const PLAIN_WASM = "plain/tenrai_tsp2_prover_wasm_bg.wasm";
const THREADS_WASM = "threads/tenrai_tsp2_prover_wasm_threads_bg.wasm";
// Leave one logical core available for the page.
const MOST_THREADS = 8;
// Fall back if the threaded worker misses its start deadline.
const START_MILLIS = 60_000;
// Stop proofs that overrun the statement's validity window.
const PROOF_MILLIS = 12 * 60_000;
export type ProofKind = "large" | "exit";

// Estimated progress at each prover stage.
const STAGE_SHARES: Readonly<Record<ProofKind, Readonly<Record<string, number>>>> = {
  large: {
    started: 0.01,
    "Preprocessed columns": 0.04,
    "Base columns": 0.09,
    "LogUp columns": 0.17,
    Composition: 0.25,
    "Evaluate columns out of domain": 0.38,
    "Compute FRI quotients": 0.49,
    "Commit FRI layers": 0.52,
    "Decommit trace trees": 0.99,
  },
  exit: {
    started: 0.02,
    "Preprocessed columns": 0.08,
    "Base columns": 0.11,
    "LogUp columns": 0.2,
    Composition: 0.26,
    "Evaluate columns out of domain": 0.43,
    "Compute FRI quotients": 0.73,
    "Commit FRI layers": 0.77,
    "Decommit trace trees": 0.96,
  },
};
// Initial browser estimates by worker thread count.
const BROWSER_SECONDS: Readonly<Record<ProofKind, readonly (readonly [number, number, number])[]>> = {
  large: [[7, 30, 60], [4, 30, 90], [2, 60, 150], [1, 120, 300], [0, 120, 360]],
  exit: [[7, 10, 30], [4, 10, 40], [2, 20, 60], [1, 40, 120], [0, 60, 180]],
};
const NATIVE_SECONDS: Readonly<Record<ProofKind, readonly [number, number]>> = { large: [10, 30], exit: [5, 15] };

export type ProofFailureKind = "cancelled" | "memory" | "unavailable" | "failed";

/** Local proving ended before submission. */
export class ProofFailure extends TenraiError {
  override name = "ProofFailure";
  readonly kind: ProofFailureKind;

  constructor(kind: ProofFailureKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface ProofProgress {
  /** Fraction complete, from zero to one. */
  share: number;
  elapsedMillis: number;
}

export interface ProveOptions {
  /** Cancel the local worker or process. */
  signal?: AbortSignal;
  onProgress?: (progress: ProofProgress) => void;
  /** Circuit class used to estimate progress. */
  kind?: ProofKind;
}

/** Estimated proof duration in seconds. */
export interface ProofEstimate {
  from: number;
  to: number;
  expected: number;
  /** True when based on a previous proof on this device. */
  measured: boolean;
}

/**
 * Generate a proof locally. Keep note secrets on the device and wipe input after use.
 * Use {@link browserProver} in a browser or {@link nativeProver} in Node.js.
 */
export interface PrivateProver {
  prove(input: Uint8Array, options?: ProveOptions): Promise<Uint8Array>;
}

export interface BrowserProverOptions {
  /** Base URL of the packaged browser prover assets. */
  folder: URL | string;
  /** Number of worker threads. Defaults to available cores minus one, capped at eight. */
  threads?: number;
  /** Worker factory for apps using a Trusted Types policy. */
  createWorker?: (url: URL) => Worker;
}

interface WorkerAnswer {
  note?: string;
  stage?: string;
  proof?: ArrayBuffer;
  failed?: string;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Check the hashes of the packaged worker assets. */
async function checkScripts(folder: URL): Promise<void> {
  const scripts = Object.keys(PROVER_FILES).filter((file) => file.endsWith(".js"));
  await Promise.all(
    scripts.map(async (file) => {
      const response = await fetch(new URL(file, folder), { cache: "no-cache" });
      const digest = response.ok ? hex(await crypto.subtle.digest("SHA-256", await response.arrayBuffer())) : "";
      if (digest !== PROVER_FILES[file]) {
        throw new ProofFailure("unavailable", `the prover file ${file} is not the reviewed one`);
      }
    }),
  );
}

/** Threaded proving requires cross-origin isolation. */
export function proverThreads(scope: { crossOriginIsolated?: boolean; navigator?: { hardwareConcurrency?: number } } = globalThis): number {
  if (!scope.crossOriginIsolated) return 0;
  return Math.max(1, Math.min(MOST_THREADS, (scope.navigator?.hardwareConcurrency ?? 2) - 1));
}

/** Estimate proving time from a prior local run or the available threads. */
export function proofEstimate(kind: ProofKind, options: { native?: boolean; threads?: number; lastSeconds?: number } = {}): ProofEstimate {
  const last = options.lastSeconds;
  if (last !== undefined && Number.isFinite(last) && last > 0) return { from: last * 0.8, to: last * 1.25, expected: last, measured: true };
  const threads = options.threads ?? proverThreads();
  const [from, to] = options.native
    ? NATIVE_SECONDS[kind]
    : (BROWSER_SECONDS[kind].find(([least]) => threads >= least) as readonly [number, number, number]).slice(1);
  return { from: from as number, to: to as number, expected: ((from as number) + (to as number)) / 2, measured: false };
}

function failureOf(text: string, notes: readonly string[]): ProofFailure {
  const all = [text, ...notes].join(" ");
  if (/memory free|could not allocate|out of memory|WebAssembly\.Memory|Memory\(\)/i.test(all)) {
    return new ProofFailure("memory", "this device or browser has too little free memory for the proof, up to about 3.5 GiB");
  }
  return new ProofFailure("failed", `the proof could not be made: ${text}`);
}

/** Run each browser proof in its own worker. */
export function browserProver(options: BrowserProverOptions): PrivateProver {
  const folder = new URL(options.folder, globalThis.location?.href);
  const start = options.createWorker ?? ((url: URL) => new Worker(url, { type: "module" }));
  return {
    async prove(input, { signal, onProgress, kind = "large" } = {}) {
      try {
        if (signal?.aborted) throw new ProofFailure("cancelled", "the proof was cancelled");
        await checkScripts(folder);
        if (signal?.aborted) throw new ProofFailure("cancelled", "the proof was cancelled");
      } catch (error) {
        input.fill(0);
        throw error;
      }
      return new Promise((resolve, reject) => {
        const began = Date.now();
        const notes: string[] = [];
        const timers: ReturnType<typeof setTimeout>[] = [];
        let worker: Worker | undefined;
        const finish = <T>(settle: (value: T) => void, value: T): void => {
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          worker?.terminate();
          if (input.buffer.byteLength) input.fill(0);
          settle(value);
        };
        const cancel = (): void => finish(reject, new ProofFailure("cancelled", "the proof was cancelled"));
        signal?.addEventListener("abort", cancel, { once: true });
        try {
          worker = start(new URL("worker.js", folder));
        } catch (error) {
          finish(reject, new ProofFailure("unavailable", `the prover cannot start here: ${String(error)}`));
          return;
        }
        const startTimer = setTimeout(
          () => finish(reject, new ProofFailure("unavailable", "the prover did not start; this browser or site may not allow it")),
          START_MILLIS,
        );
        timers.push(startTimer);
        timers.push(setTimeout(() => finish(reject, new ProofFailure("failed", "the proof took too long for its statement to stay valid")), PROOF_MILLIS));
        worker.onmessage = ({ data }: MessageEvent<WorkerAnswer>) => {
          if (data.note) {
            notes.push(data.note);
          } else if (data.stage) {
            if (data.stage === "started") clearTimeout(startTimer);
            const share = STAGE_SHARES[kind][data.stage];
            if (share !== undefined) onProgress?.({ share, elapsedMillis: Date.now() - began });
          } else if (data.proof) {
            finish(resolve, new Uint8Array(data.proof));
          } else {
            finish(reject, failureOf(String(data.failed ?? ""), notes));
          }
        };
        worker.onerror = (event) => finish(reject, failureOf(event.message || "the prover stopped", notes));
        worker.postMessage(
          {
            input: input.buffer,
            threads: options.threads ?? proverThreads(),
            sha256: { plain: PROVER_FILES[PLAIN_WASM], threads: PROVER_FILES[THREADS_WASM] },
          },
          [input.buffer as ArrayBuffer],
        );
      });
    },
  };
}

interface NodeChild {
  stdin: { end(bytes: Uint8Array): void };
  stdout: { on(event: "data", listener: (chunk: Uint8Array) => void): void };
  stderr: { on(event: "data", listener: (chunk: Uint8Array) => void): void };
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "close", listener: (code: number | null) => void): void;
  kill(): void;
}

function joined(chunks: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

/** Pass proof input to `tenrai-tsp2-prove` over a local pipe. */
export function nativeProver(options: { path: string }): PrivateProver {
  return {
    async prove(input, { signal } = {}) {
      const { spawn } = (await import(/* @vite-ignore */ NODE_CHILD_PROCESS)) as { spawn(path: string, args: string[], options: { stdio: string[] }): NodeChild };
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          input.fill(0);
          reject(new ProofFailure("cancelled", "the proof was cancelled"));
          return;
        }
        const output: Uint8Array[] = [];
        const errors: Uint8Array[] = [];
        const child = spawn(options.path, [], { stdio: ["pipe", "pipe", "pipe"] });
        const cancel = (): void => child.kill();
        signal?.addEventListener("abort", cancel, { once: true });
        child.stdout.on("data", (chunk) => output.push(chunk));
        child.stderr.on("data", (chunk) => errors.push(chunk));
        child.on("error", (error) => {
          signal?.removeEventListener("abort", cancel);
          input.fill(0);
          reject(new ProofFailure("unavailable", `the prover ${options.path} does not start: ${error.message}`));
        });
        child.on("close", (code) => {
          signal?.removeEventListener("abort", cancel);
          input.fill(0);
          if (signal?.aborted) reject(new ProofFailure("cancelled", "the proof was cancelled"));
          else if (code === 0) resolve(joined(output));
          else reject(failureOf(new TextDecoder().decode(joined(errors)).trim() || `the prover ended with ${code}`, []));
        });
        child.stdin.end(input);
      });
    },
  };
}

/** Select the local browser worker or native process. */
export function localProver(options: { folder?: URL | string; path?: string; threads?: number }): PrivateProver {
  if (typeof Worker === "function" && options.folder !== undefined) {
    return browserProver({ folder: options.folder, ...(options.threads === undefined ? {} : { threads: options.threads }) });
  }
  if (options.path !== undefined) return nativeProver({ path: options.path });
  throw new ProofFailure("unavailable", "name the hosted prover folder in a page, or the native prover under Node");
}
