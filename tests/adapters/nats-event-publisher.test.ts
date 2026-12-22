import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { ACKNOWLEDGEMENT_WAIT_MS, CONNECTION_WAIT_MS, NatsEventPublisher } from "../../src/adapters/nats/nats-event-publisher.js";
import { createPool } from "../../src/adapters/postgres/postgres-store.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/harness.js";

async function silentBroker() {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `nats://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const goDown = async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  };
  return { url, sockets, goDown };
}

describe("NatsEventPublisher", () => {
  it("gives a silent broker up before the database ends the relay's transaction, whatever the statement timeout", () => {
    for (const statementTimeoutMs of [100, 5000, 60_000]) {
      const limit = Number(createPool("postgres://user@db/payments", 1, statementTimeoutMs).options.idle_in_transaction_session_timeout);
      expect(CONNECTION_WAIT_MS + ACKNOWLEDGEMENT_WAIT_MS).toBeLessThan(limit);
    }
  });

  it("fails a publish after that wait, while the attempt to connect goes on and later ones join it", async () => {
    const broker = await silentBroker();
    const publisher = new NatsEventPublisher(broker.url, new RecordingLogger(), undefined, 50);
    const publish = () => publisher.publish("chance.payments.DepositSucceeded.t1", {} as CloudEvent<unknown>, "event-1");
    let connecting = true;
    const attempt = publisher
      .ready()
      .catch((error: unknown) => error)
      .finally(() => (connecting = false));

    await expect(publish()).rejects.toThrow("timeout");
    await expect(publish()).rejects.toThrow("timeout");
    expect(connecting).toBe(true);
    expect(broker.sockets).toHaveLength(1);

    await broker.goDown();
    await expect(attempt).resolves.toBeInstanceOf(Error);
  });
});
