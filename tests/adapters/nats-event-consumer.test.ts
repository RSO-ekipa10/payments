import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NatsEventConsumer } from "../../src/adapters/nats/nats-event-consumer.js";
import { RecordingLogger } from "../support/harness.js";

const connect = vi.hoisted(() => vi.fn<() => Promise<never>>());
vi.mock("@nats-io/transport-node", async (original) => ({ ...(await original<object>()), connect }));

describe("NatsEventConsumer without a broker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    connect.mockReset().mockRejectedValue(new Error("connection refused"));
  });
  afterEach(() => void vi.useRealTimers());

  it("asks for it less and less often, up to every half a minute, and stops in the middle of a wait", async () => {
    const begin = Date.now();
    const triedAt: number[] = [];
    connect.mockImplementation(() => (triedAt.push((Date.now() - begin) / 1000), Promise.reject(new Error("connection refused"))));
    const logger = new RecordingLogger();
    const consumer = new NatsEventConsumer("nats://nobody:4222", logger, [{ stream: "TENANTS", durable: "payments-test", filterSubject: "chance.tenants.>", handler: () => Promise.resolve() }]);

    consumer.start();
    await vi.advanceTimersByTimeAsync(120_000);
    await consumer.stop();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(triedAt).toEqual([0, 4, 12, 28, 58, 88, 118]);
    expect(logger.lines).toHaveLength(7);
  });
});
