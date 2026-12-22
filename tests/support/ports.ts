import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import type { Server } from "node:net";

const given = new Set<number>();

/** False when somebody else listens on the port. */
function tryPort(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException): void => (error.code === "EADDRINUSE" ? resolve(false) : reject(error));
    server.once("error", failed);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", failed);
      resolve(true);
    });
  });
}

/**
 * Listens on a port below those the system hands out by itself (from 32768 on Linux), and never on the same one twice.
 * One of the system's is anybody's as soon as it is closed: another run on the machine then answers in place of the
 * neighbour that went down, or sits on the port meant for the service.
 */
export async function listen(server: Server): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 32_000);
    if (given.has(port)) continue;
    given.add(port);
    if (await tryPort(server, port)) return port;
  }
}

/** A port where nobody listens. */
export async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
