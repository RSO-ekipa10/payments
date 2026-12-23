import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { listen } from "./ports.js";

/** A wire between a client and a server on this machine, which a test can cut, or let go dead without a word to either. */
export class Wire {
  port = 0;
  /** Bytes the client has sent. */
  sent = 0;
  private readonly pairs = new Set<readonly [Socket, Socket]>();
  // Without a delay: the system would hold small pieces back for 40 ms, which no other test server does.
  private readonly server = createServer({ noDelay: true }, (near) => {
    const far = connect({ port: this.target(), host: "127.0.0.1", noDelay: true });
    const pair = [near, far] as const;
    this.pairs.add(pair);
    near.on("data", (data) => (this.sent += data.length));
    near.pipe(far).pipe(near);
    const over = (): void => {
      for (const socket of pair) socket.destroy();
      this.pairs.delete(pair);
    };
    for (const socket of pair) socket.on("error", over).on("close", over);
  });

  constructor(private readonly target: () => number) {}

  async start(): Promise<void> {
    this.port = await listen(this.server);
  }

  /** Connections there are now. */
  get open(): number {
    return this.pairs.size;
  }

  /** Nothing passes the present connections any more, and they stay open; new ones work. */
  goDead(): void {
    for (const [near, far] of this.pairs) {
      near.unpipe(far).resume();
      far.unpipe(near).resume();
    }
  }

  cut(): void {
    for (const pair of this.pairs) for (const socket of pair) socket.destroy();
  }

  async stop(): Promise<void> {
    this.cut();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
