import { createServer } from "node:net";
import type { Socket } from "node:net";

const INFO = { server_id: "fake", server_name: "fake", version: "2.12.0", proto: 1, max_payload: 1_048_576, headers: true };
const NO_RESPONDERS = "NATS/1.0 503\r\n\r\n";

/** A NATS server without JetStream: it takes connections, keeps their names and tells every request that nobody answers. */
export class FakeBroker {
  readonly names: string[] = [];
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer((socket) => this.serve(socket));

  async start(port: number): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    const closed = new Promise((resolve) => this.server.close(resolve));
    for (const socket of this.sockets) socket.destroy();
    await closed;
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => undefined).on("close", () => this.sockets.delete(socket));
    let inbox = "";
    let waiting = "";
    socket.write(`INFO ${JSON.stringify(INFO)}\r\n`);
    socket.on("data", (chunk: Buffer) => {
      const lines = (waiting + chunk.toString("latin1")).split("\r\n");
      waiting = lines.pop() ?? "";
      for (const line of lines) {
        const [verb, ...words] = line.split(" ");
        if (verb === "CONNECT") this.names.push((JSON.parse(line.slice(8)) as { name: string }).name);
        if (verb === "PING") socket.write("PONG\r\n");
        if (verb === "SUB") inbox = words.at(-1) ?? "";
        // A request: subject, reply subject, size.
        if (verb === "PUB" && words.length === 3) socket.write(`HMSG ${words[1]} ${inbox} ${NO_RESPONDERS.length} ${NO_RESPONDERS.length}\r\n${NO_RESPONDERS}\r\n`);
      }
    });
  }
}
