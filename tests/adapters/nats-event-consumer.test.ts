import { trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACK_WAIT_MS, NatsEventConsumer } from "../../src/adapters/nats/nats-event-consumer.js";
import type { ConsumerSpec, NatsEventConsumerOptions } from "../../src/adapters/nats/nats-event-consumer.js";
import { MIGRATION_LOCK_WAIT_MS } from "../../src/adapters/postgres/migrate.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import { SHUTDOWN_TIMEOUT_MS } from "../../src/shutdown.js";
import type { ConsumedEventHandler } from "../../src/usecases/ports.js";
import { FakeNats } from "../support/fake-nats.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";

// Against a stand-in for the broker, which can go away and come back; tests/integration has a real one.

// How long these take is up to a busy machine; only a test that hangs gets this far.
const PATIENT = { timeout: 15_000, interval: 5 };
vi.setConfig({ testTimeout: 40_000 });

const TENANTS = { stream: "TENANTS", durable: "payments-tenants", filterSubject: "chance.tenants.TenantCreated.*" };
const TRADING = { stream: "TRADING", durable: "payments-trading", filterSubject: "chance.trading.WithdrawalRefunded.*" };
const REFUSAL = { code: 400, err_code: 10_148, description: "consumer already exists" };

describe("the durable consumers", () => {
  let broker: FakeNats;
  let logger: RecordingLogger;
  let running: NatsEventConsumer[];
  let handled: string[];

  beforeEach(() => {
    broker = new FakeNats();
    broker.addStream("TENANTS");
    logger = new RecordingLogger();
    running = [];
    handled = [];
  });
  afterEach(async () => {
    for (const consumer of running) await consumer.stop();
    await broker.down();
  });

  const handle: ConsumedEventHandler = (event) => {
    handled.push(event.id);
    return Promise.resolve();
  };
  function consume(url: string, specs: ConsumerSpec[] = [{ ...TENANTS, handler: handle }], options: NatsEventConsumerOptions = { retryMs: 5, maxRetryMs: 20 }) {
    const consumer = new NatsEventConsumer(url, logger, specs, options);
    running.push(consumer);
    consumer.start();
    return consumer;
  }
  const publish = (id: string, { stream, filterSubject } = TENANTS, headers: Record<string, string> = {}) =>
    broker.publish(stream, filterSubject.replace("*", id), { specversion: "1.0", id, type: "si.chance.test.Event.v1", source: "/chance/test", tenantid: TENANT_A, data: { tenantId: TENANT_A } }, headers);
  const eventually = (expectations: () => void) => vi.waitFor(expectations, PATIENT);
  const warnings = () => logger.lines.filter(({ level }) => level === "warn");
  const verdicts = () => broker.verdicts.map(({ subject, kind, delayMs }) => [subject.split(".").at(-1), kind, delayMs]);

  it("start at the stream's first message, keep their place under their name, and never give an event up", async () => {
    publish("first");
    consume(await broker.up());

    await eventually(() => expect(verdicts()).toEqual([["first", "+ACK", null]]));
    expect(broker.configOf("TENANTS", "payments-tenants")).toMatchObject({
      durable_name: "payments-tenants",
      filter_subject: "chance.tenants.TenantCreated.*",
      deliver_policy: "all",
      ack_policy: "explicit",
      max_deliver: -1,
      max_ack_pending: -1,
      ack_wait: ACK_WAIT_MS * 1_000_000,
    });
  });

  it("have longer for an event than a new tenant may wait for the migration lock", () => {
    expect(ACK_WAIT_MS).toBeGreaterThan(MIGRATION_LOCK_WAIT_MS);
  });

  it("give an event back that failed, for longer each time, and acknowledge it once it is handled", async () => {
    let failures = 3;
    publish("first");
    consume(await broker.up(), [{ ...TENANTS, handler: (event) => (failures-- > 0 ? Promise.reject(new Error("the database is down")) : handle(event)) }]);

    await eventually(() => expect(verdicts()).toEqual([["first", "-NAK", 1000], ["first", "-NAK", 2000], ["first", "-NAK", 4000], ["first", "+ACK", null]]));
    expect(handled).toEqual(["first"]);
  });

  it("handle each message in the trace that its header names, and one without the header in none", async () => {
    const tracing = await startTracing({ service: "payments", version: "test", endpoint: null, tenantOf: () => null, logger });
    try {
      const seen: unknown[] = [];
      const traceId = "0af7651916cd43dd8448eb211c80319c";
      publish("traced", TENANTS, { traceparent: `00-${traceId}-b7ad6b7169203331-01` });
      publish("untraced", TENANTS, { "Nats-Msg-Id": "2" });
      publish("bare");
      consume(await broker.up(), [{ ...TENANTS, handler: (event) => (seen.push([event.id, trace.getActiveSpan()?.spanContext().traceId]), Promise.resolve()) }]);

      await eventually(() => expect(seen).toEqual([["traced", traceId], ["untraced", undefined], ["bare", undefined]]));
    } finally {
      await tracing.stop();
    }
  });

  it("handle an event whose headers cannot be read like one without any, and go on with the next", async () => {
    publish("odd", TENANTS, { "Trace Id": "1", traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" });
    publish("next");
    consume(await broker.up(), [{ ...TENANTS, handler: handle }]);

    await eventually(() => expect(broker.verdicts.map(({ kind }) => kind)).toEqual(["+ACK", "+ACK"]));
    expect(handled).toEqual(["odd", "next"]);
    expect(warnings()).toEqual([]);
  });

  it("do not wait for each other: with one stream missing the other is read, and that one as soon as it exists", async () => {
    publish("tenant");
    consume(await broker.up(), [{ ...TRADING, handler: handle }, { ...TENANTS, handler: handle }]);
    await eventually(() => expect(handled).toEqual(["tenant"]));
    await eventually(() => expect(warnings().length).toBeGreaterThan(1));
    expect(warnings()[0]).toMatchObject({ fields: { stream: "TRADING", attempt: 1 }, message: expect.stringContaining("does not exist yet") });

    broker.addStream("TRADING");
    publish("refund", TRADING);
    await eventually(() => expect(handled).toEqual(["tenant", "refund"]));
  });

  it("say which of them the broker will not have, until it does", async () => {
    broker.addStream("TRADING");
    broker.consumerError = REFUSAL;
    const consumer = consume(await broker.up(), [{ ...TENANTS, handler: handle }, { ...TRADING, handler: handle }]);
    await eventually(() => expect(consumer.refused()).toEqual([TENANTS.durable, TRADING.durable]));

    broker.consumerError = null;
    publish("tenant");
    await eventually(() => expect(handled).toEqual(["tenant"]));
    await eventually(() => expect(consumer.refused()).toEqual([]));
  });

  it("are not refused when the broker is away or not ready, nor when a stream is missing", async () => {
    const url = await broker.up();
    await broker.down();
    const consumer = consume(url, [{ ...TENANTS, handler: handle }, { ...TRADING, handler: handle }]);
    await eventually(() => expect(warnings().length).toBeGreaterThan(2));
    expect(consumer.refused()).toEqual([]);

    let asked = 0;
    broker.onRequest = (subject) => void (asked += subject.includes("CONSUMER.CREATE.TENANTS") ? 1 : 0);
    broker.consumerError = { code: 503, err_code: 10_008, description: "JetStream system temporarily unavailable" };
    await broker.up(Number(new URL(url).port));
    await eventually(() => expect(asked).toBeGreaterThan(2));
    await eventually(() => expect(warnings().some(({ message }) => message?.includes("does not exist yet"))).toBe(true));
    expect(consumer.refused()).toEqual([]);
  });

  it("are not the version's fault any more once they have read, whatever the broker says later", async () => {
    const url = await broker.up();
    const consumer = consume(url);
    publish("tenant");
    await eventually(() => expect(handled).toEqual(["tenant"]));

    // Turned away twice, the client gives up; the next connection asks for its consumers again.
    await broker.down();
    broker.refusing = true;
    broker.consumerError = REFUSAL;
    const before = warnings().length;
    await broker.up(Number(new URL(url).port));
    await eventually(() => expect(warnings().length).toBeGreaterThan(before));
    let asked = 0;
    broker.onRequest = (subject) => void (asked += subject.includes("CONSUMER.CREATE.TENANTS") ? 1 : 0);
    broker.refusing = false;
    await eventually(() => expect(asked).toBeGreaterThan(2));
    expect(consumer.refused()).toEqual([]);
  });

  it("ask less and less often for a broker that is not there, up to a limit, and read once it is", async () => {
    const url = await broker.up();
    await broker.down();
    const pauses = vi.spyOn(globalThis, "setTimeout");
    // Numbers that no other timer uses.
    consume(url, undefined, { retryMs: 7, maxRetryMs: 61 });
    await eventually(() => expect(warnings().length).toBeGreaterThan(6));
    const waits = pauses.mock.calls.map(([, ms]) => ms).filter((ms) => ms !== undefined && [7, 14, 28, 56, 61, 112].includes(ms));
    pauses.mockRestore();
    expect(waits.slice(0, 6)).toEqual([7, 14, 28, 56, 61, 61]);

    publish("first");
    await broker.up(Number(new URL(url).port));
    await eventually(() => expect(handled).toEqual(["first"]));
  });

  it("go on where they were after the broker was away", async () => {
    const url = await broker.up();
    consume(url);
    publish("before");
    await eventually(() => expect(broker.verdicts).toHaveLength(1));

    await broker.down();
    publish("meanwhile");
    await broker.up(Number(new URL(url).port));
    await eventually(() => expect(handled).toEqual(["before", "meanwhile"]));
  });

  it("connect anew after the broker came back and refused them for a while, which ends the client's own attempts", async () => {
    const url = await broker.up();
    consume(url);
    publish("before");
    await eventually(() => expect(broker.verdicts).toHaveLength(1));

    await broker.down();
    broker.refusing = true;
    await broker.up(Number(new URL(url).port));
    await eventually(() => expect(warnings().length).toBeGreaterThan(1));
    broker.refusing = false;
    publish("meanwhile");
    await eventually(() => expect(handled).toEqual(["before", "meanwhile"]));
  });

  it("finish the event in hand before they stop, and give the fetched ones back for the next instance", async () => {
    let finish: () => void = () => undefined;
    publish("current");
    publish("fetched");
    const url = await broker.up();
    const consumer = consume(url, [{ ...TENANTS, handler: (event) => handle(event).then(() => new Promise<void>((resolve) => (finish = resolve))) }]);
    await eventually(() => expect(handled).toEqual(["current"]));

    let stopped = false;
    const stopping = consumer.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect({ stopped, verdicts: verdicts() }).toEqual({ stopped: false, verdicts: [] });
    finish();
    await stopping;

    await eventually(() => expect(verdicts()).toEqual([["current", "+ACK", null], ["fetched", "-NAK", null]]));
    expect(handled).toEqual(["current"]);
    consume(url);
    await eventually(() => expect(handled).toEqual(["current", "fetched"]));
  });

  it("stop also when they are only about to read", async () => {
    let stopping: Promise<void> | undefined;
    const consumer = consume(await broker.up());
    broker.onRequest = (subject) => {
      if (subject.startsWith("$JS.API.CONSUMER.CREATE.")) stopping ??= consumer.stop();
    };
    await eventually(() => expect(stopping).toBeDefined());
    // Without an end to the reading that has just begun, the test runs into its time limit.
    await stopping;
  });

  it.each([["before it said anything", true], ["after they had begun to read", false]])("stop in the time a shutdown has when the broker hangs, %s", async (_when, fromTheStart) => {
    broker.silent = fromTheStart;
    publish("first");
    const consumer = consume(await broker.up());
    if (!fromTheStart) await eventually(() => expect(broker.verdicts).toHaveLength(1));
    broker.silent = true;

    const at = performance.now();
    await consumer.stop();
    expect(performance.now() - at).toBeLessThan(SHUTDOWN_TIMEOUT_MS);
  });

  it("stop at once while they wait for the next attempt", async () => {
    const url = await broker.up();
    await broker.down();
    const consumer = consume(url, undefined, { retryMs: 3_600_000, maxRetryMs: 3_600_000 });
    await eventually(() => expect(warnings()).toHaveLength(1));
    // Without that the test runs into its time limit.
    await consumer.stop();
  });
});
