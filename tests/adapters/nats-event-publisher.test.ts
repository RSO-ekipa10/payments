import { createServer } from "node:net";
import type { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { ACKNOWLEDGEMENT_WAIT_MS, CONNECTION_WAIT_MS, NatsEventPublisher, STREAM_NAME } from "../../src/adapters/nats/nats-event-publisher.js";
import { createPool } from "../../src/adapters/postgres/postgres-store.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { SHUTDOWN_TIMEOUT_MS } from "../../src/shutdown.js";
import { FakeNats } from "../support/fake-nats.js";
import { RecordingLogger } from "../support/harness.js";
import { listen } from "../support/ports.js";

async function silentBroker() {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
  const url = `nats://127.0.0.1:${await listen(server)}`;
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
    const publisher = new NatsEventPublisher(broker.url, new RecordingLogger(), { connectionWaitMs: 50 });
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

  it("connects anew after the broker came back and refused it for a while, which ends the client's own attempts", async () => {
    const broker = new FakeNats();
    const url = await broker.up();
    const publisher = new NatsEventPublisher(url, new RecordingLogger());
    const publish = (tenant: string) => publisher.publish(`chance.payments.DepositSucceeded.${tenant}`, {} as CloudEvent<unknown>, tenant);
    await publish("t1");
    const { nc } = await publisher.ready();

    await broker.down();
    broker.refusing = true;
    await broker.up(Number(new URL(url).port));
    await nc.closed();
    await expect(publish("t2")).rejects.toThrow();
    broker.refusing = false;
    await publish("t3");
    expect(broker.subjectsIn(STREAM_NAME)).toEqual(["chance.payments.DepositSucceeded.t1", "chance.payments.DepositSucceeded.t3"]);

    await publisher.close();
    await broker.down();
  });

  it("closes in the time a shutdown has although the broker hangs", async () => {
    const broker = new FakeNats();
    const publisher = new NatsEventPublisher(await broker.up(), new RecordingLogger());
    const { nc } = await publisher.ready();
    broker.silent = true;

    const at = performance.now();
    await publisher.close();
    expect(performance.now() - at).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
    expect(nc.isClosed()).toBe(true);
    await broker.down();
  });
});
