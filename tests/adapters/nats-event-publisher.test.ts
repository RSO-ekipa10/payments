import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { NatsEventPublisher } from "../../src/adapters/nats/nats-event-publisher.js";
import type { CloudEvent } from "../../src/domain/events.js";
import { RecordingLogger } from "../support/harness.js";

describe("NatsEventPublisher", () => {
  it("does not wait for a silent broker for as long as its client would, and later publishes join the attempt under way", async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    const publisher = new NatsEventPublisher(`nats://127.0.0.1:${port}`, new RecordingLogger(), undefined, 50);
    const publish = () => publisher.publish("chance.payments.DepositSucceeded.t1", {} as CloudEvent<unknown>, "event-1");

    const started = Date.now();
    await expect(publish()).rejects.toThrow("timeout");
    await expect(publish()).rejects.toThrow("timeout");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(sockets).toHaveLength(1);

    const attempt = publisher.ready().catch((error: unknown) => error);
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => silent.close(resolve));
    await expect(attempt).resolves.toBeInstanceOf(Error);
  });
});
