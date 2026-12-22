import { createServer } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
  method: string;
  /** With the query, as sent. */
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  /** How long the caller waited before it hung up; null when it got its answer or still waits. */
  gaveUpAfterMs: number | null;
}

export interface Reply {
  status: number;
  /** Sent as JSON; none for undefined. */
  json?: unknown;
  headers?: Record<string, string>;
}

/** Decides the answer to one request; null leaves the request hanging until the server stops. */
export type Script = (request: Received, index: number) => Reply | null;

/** An HTTP server on a free local port whose answers each test scripts; it records every request it gets. */
export class StubServer {
  readonly received: Received[] = [];
  url = "";
  private script: Script = () => ({ status: 404, json: { code: "not_found" } });
  private readonly server = createServer((request, response) => void this.handle(request, response));

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** Every request from now on, until the next call. */
  answer(script: Script | Reply): void {
    this.received.length = 0;
    this.script = typeof script === "function" ? script : () => script;
  }

  /** One reply per request, in order; the last one repeats. */
  answerInTurn(...replies: Reply[]): void {
    this.answer((_request, index) => replies[Math.min(index, replies.length - 1)] ?? null);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const received: Received = { method: request.method ?? "", path: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8"), gaveUpAfterMs: null };
    const at = performance.now();
    response.on("close", () => {
      if (!response.writableFinished) received.gaveUpAfterMs = performance.now() - at;
    });
    const reply = this.script(received, this.received.push(received) - 1);
    if (reply === null) return;
    const type = reply.status >= 400 ? "application/problem+json" : "application/json";
    response.writeHead(reply.status, reply.json === undefined ? reply.headers : { "content-type": type, ...reply.headers });
    response.end(reply.json === undefined ? undefined : JSON.stringify(reply.json));
  }
}

/** An address nothing listens on: a connection to it is refused. */
export async function refusingUrl(): Promise<string> {
  const server = new StubServer();
  await server.start();
  await server.stop();
  return server.url;
}
