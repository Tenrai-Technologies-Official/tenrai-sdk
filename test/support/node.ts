import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";

export interface Peer {
  socket: WebSocket;
  url: URL;
  protocol: string;
  received: unknown[];
}

type Route = (request: IncomingMessage) => { status: number; body: unknown };

/** A node stand-in: REST routes from a table and every socket handed to the test. */
export class FakeNode {
  readonly url: string;
  readonly routes: Map<string, Route>;
  readonly peers: Peer[] = [];
  readonly #server: ReturnType<typeof createServer>;
  readonly #sockets: WebSocketServer;

  private constructor(
    server: ReturnType<typeof createServer>,
    sockets: WebSocketServer,
    url: string,
    routes: Map<string, Route>,
  ) {
    this.#server = server;
    this.#sockets = sockets;
    this.url = url;
    this.routes = routes;
    sockets.on("connection", (socket, request) => {
      const peer: Peer = {
        socket,
        url: new URL(request.url ?? "/", url),
        protocol: socket.protocol,
        received: [],
      };
      socket.on("message", (data) => peer.received.push(JSON.parse(String(data))));
      this.peers.push(peer);
    });
  }

  static async start(): Promise<FakeNode> {
    const routes = new Map<string, Route>();
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const route = routes.get(new URL(request.url ?? "/", "http://node").pathname);
      const answer = route ? route(request) : { status: 404, body: { api_version: 1, code: "not_found", message: "no route" } };
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    });
    const sockets = new WebSocketServer({
      server,
      handleProtocols: (protocols) => protocols.values().next().value ?? false,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return new FakeNode(server, sockets, `http://127.0.0.1:${port}`, routes);
  }

  /** The socket that connected as number `index`, counting from 0. */
  async peer(index: number): Promise<Peer> {
    await waitFor(() => this.peers.length > index);
    const peer = this.peers[index];
    if (!peer) {
      throw new Error(`socket ${index} never connected`);
    }
    return peer;
  }

  async close(): Promise<void> {
    for (const client of this.#sockets.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.#sockets.close(() => resolve()));
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}

export function send(peer: Peer, type: string, data: unknown): void {
  peer.socket.send(JSON.stringify({ type, data }));
}

export function cut(height: number) {
  const id = height.toString(16).padStart(96, "0");
  return { height, cut_id: id, state_root: id, validator_set_id: id };
}

export function waitFor(check: () => boolean, millis = 3_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (check()) {
        resolve();
      } else if (Date.now() - started > millis) {
        reject(new Error("condition not met in time"));
      } else {
        setTimeout(poll, 5);
      }
    };
    poll();
  });
}
