import { AddressApi, KeysApi, ProofsApi } from "./api/address.ts";
import { ChainApi, EconomicsApi, FeesApi } from "./api/chain.ts";
import { PrivateTransfersApi } from "./api/private.ts";
import { BlocksApi, CutsApi } from "./api/ledger.ts";
import { MempoolApi } from "./api/mempool.ts";
import { NetworkApi, NodeApi, WorkApi } from "./api/node.ts";
import { StakingApi } from "./api/staking.ts";
import { TransactionsApi } from "./api/transactions.ts";
import { type CallOptions, type Target, Transport, type TransportOptions } from "./http.ts";
import { EventStream, type EventStreamOptions } from "./sockets/events.ts";
import { LiveSocket, type LiveSocketOptions } from "./sockets/live.ts";
import { type ReconnectOptions, type WebSocketConstructor, webSocketConstructor } from "./sockets/socket.ts";

export interface ClientOptions extends TransportOptions {
  /** WebSocket implementation for runtimes without a global one. */
  WebSocket?: WebSocketConstructor;
  /** Reconnect policy shared by the client's sockets. */
  reconnect?: ReconnectOptions;
}

/** Client for a Tenrai node or gateway. */
export class TenraiClient {
  readonly node: NodeApi;
  readonly chain: ChainApi;
  readonly economics: EconomicsApi;
  readonly fees: FeesApi;
  readonly privateTransfers: PrivateTransfersApi;
  readonly mempool: MempoolApi;
  readonly work: WorkApi;
  readonly network: NetworkApi;
  readonly transactions: TransactionsApi;
  readonly blocks: BlocksApi;
  readonly cuts: CutsApi;
  readonly staking: StakingApi;
  readonly address: AddressApi;
  readonly keys: KeysApi;
  readonly proofs: ProofsApi;
  readonly #http: Transport;
  readonly #WebSocket: WebSocketConstructor | undefined;
  readonly #reconnect: ReconnectOptions | undefined;

  constructor(options: ClientOptions = {}) {
    this.#http = new Transport(options);
    this.#WebSocket = options.WebSocket;
    this.#reconnect = options.reconnect;
    this.node = new NodeApi(this.#http);
    this.chain = new ChainApi(this.#http);
    this.economics = new EconomicsApi(this.#http);
    this.fees = new FeesApi(this.#http);
    this.privateTransfers = new PrivateTransfersApi(this.#http);
    this.mempool = new MempoolApi(this.#http);
    this.work = new WorkApi(this.#http);
    this.network = new NetworkApi(this.#http);
    this.transactions = new TransactionsApi(this.#http, {
      factory: () => this.#WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket,
      reconnect: this.#reconnect,
    });
    this.blocks = new BlocksApi(this.#http);
    this.cuts = new CutsApi(this.#http);
    this.staking = new StakingApi(this.#http);
    this.address = new AddressApi(this.#http);
    this.keys = new KeysApi(this.#http);
    this.proofs = new ProofsApi(this.#http);
  }

  get url(): string {
    return this.#http.base.href;
  }

  get target(): Target {
    return this.#http.target;
  }

  /** `GET /health`: true when the server answers "ok". */
  async health(options?: CallOptions): Promise<boolean> {
    return (await this.#http.text("/health", options)).trim() === "ok";
  }

  /** Opens `/v1/ws` for subscriptions and read requests. */
  live(options: LiveSocketOptions = {}): LiveSocket {
    return new LiveSocket(this.#http, webSocketConstructor(this.#WebSocket), {
      reconnect: this.#reconnect,
      ...options,
    });
  }

  /** Follow finalized cuts, resuming by height after reconnects. */
  events(options: EventStreamOptions = {}): EventStream {
    return new EventStream(this.#http, webSocketConstructor(this.#WebSocket), {
      reconnect: this.#reconnect,
      ...options,
    });
  }
}
