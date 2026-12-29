import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { PERSON_EVERY, RETRY_MAX_MS, handleDelivery, retryDelayMs } from "../../src/adapters/events/delivery.js";
import type { Delivery } from "../../src/adapters/events/delivery.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import { createLogger } from "../../src/logger.js";
import { TenantNotReady, UnprocessableEvent } from "../../src/usecases/errors.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

const event = {
  specversion: "1.0",
  id: "evt-1",
  type: "si.chance.tenants.TenantCreated.v1",
  source: "/chance/tenants",
  tenantid: TENANT_A,
  data: { tenantId: TENANT_A },
};

/** A message that notes how it was settled. */
function delivery(body: unknown, deliveryCount = 1, traceparent: string | null = null) {
  const settled: string[] = [];
  const message: Delivery = {
    data: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)),
    subject: `chance.tenants.TenantCreated.${TENANT_A}`,
    traceparent,
    deliveryCount,
    ack: () => void settled.push("ack"),
    nak: (delayMs) => void settled.push(`nak ${String(delayMs)}`),
    term: (reason) => void settled.push(`term ${String(reason)}`),
  };
  return { message, settled };
}

describe("retryDelayMs", () => {
  it("doubles from one second and stops at thirty", () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(retryDelayMs)).toEqual([1000, 2000, 4000, 8000, 16_000, RETRY_MAX_MS, RETRY_MAX_MS]);
    expect(retryDelayMs(0)).toBe(1000);
  });
});

describe("handleDelivery", () => {
  it("parses the event, hands it over, and acknowledges only once the handler is done", async () => {
    const { message, settled } = delivery(event);
    const handler = vi.fn(async () => {
      expect(settled).toEqual([]);
      await Promise.resolve();
    });

    await expect(handleDelivery(message, handler, new RecordingLogger())).resolves.toBe("acked");

    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: "evt-1", tenantId: TENANT_A, data: { tenantId: TENANT_A } }));
    expect(settled).toEqual(["ack"]);
  });

  it("asks for a redelivery with a growing delay when the handler fails, also for a tenant that is not ready", async () => {
    for (const [error, count, delay] of [
      [new Error("database is down"), 1, 1000],
      [new TenantNotReady(TENANT_A), 3, 4000],
    ] as const) {
      const { message, settled } = delivery(event, count);
      const logger = new RecordingLogger();
      await expect(handleDelivery(message, () => Promise.reject(error), logger)).resolves.toBe("retry");
      expect(settled).toEqual([`nak ${delay}`]);
      expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: expect.objectContaining({ eventId: "evt-1", deliveryCount: count }) }));
    }
  });

  it("calls a person about once an hour for an event that keeps failing", async () => {
    const logger = new RecordingLogger();
    for (const count of [PERSON_EVERY - 1, PERSON_EVERY, PERSON_EVERY + 1, 2 * PERSON_EVERY]) {
      const { message, settled } = delivery(event, count);
      await expect(handleDelivery(message, () => Promise.reject(new TenantNotReady(TENANT_A)), logger)).resolves.toBe("retry");
      expect(settled).toEqual([`nak ${RETRY_MAX_MS}`]);
    }
    expect(logger.lines.map(({ level }) => level)).toEqual(["warn", "error", "warn", "error"]);
    expect(logger.lines[1]?.fields).toMatchObject({ needsPerson: true, eventId: "evt-1", deliveryCount: PERSON_EVERY });
    expect(PERSON_EVERY * RETRY_MAX_MS).toBe(3_600_000);
  });

  it("drops what can never be handled, with an error log: no JSON, no CloudEvent, or the handler's verdict", async () => {
    const cases: [unknown, () => Promise<void>][] = [
      ["{not json", () => Promise.resolve()],
      [{ ...event, tenantid: "acme" }, () => Promise.resolve()],
      [event, () => Promise.reject(new UnprocessableEvent("wrong type"))],
    ];
    for (const [body, handler] of cases) {
      const { message, settled } = delivery(body);
      const logger = new RecordingLogger();
      await expect(handleDelivery(message, handler, logger)).resolves.toBe("dropped");
      expect(settled).toEqual([expect.stringMatching(/^term /)]);
      expect(logger.lines).toEqual([expect.objectContaining({ level: "error", fields: expect.objectContaining({ needsPerson: true }) })]);
    }
  });

  it("is one span per delivery in the trace of the message, failed when it is given back or dropped, and named in the log", async () => {
    const store = await startTraceStore();
    const tracing = await startTracing({ service: "payments", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger("info", "test", new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>), done()) }));
    const [trace, publisher] = ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"];
    const deliver = (body: unknown, handler: () => Promise<void>) => handleDelivery(delivery(body, 1, `00-${trace}-${publisher}-01`).message, handler, logger);

    await deliver(event, () => Promise.reject(Object.assign(new Error("no user ana@example.com"), { code: "23503" })));
    await deliver(event, () => Promise.resolve(logger.info({}, "from the handler")));
    await deliver(event, () => Promise.reject(new UnprocessableEvent("wrong type")));
    await deliver("{not json", () => Promise.resolve());
    await tracing.stop();
    await store.close();

    const spans = store.spans();
    expect(spans.map(({ name, failed, attributes }) => [name, failed, attributes["error.type"]])).toEqual([
      [`process ${event.type}`, true, "23503"],
      [`process ${event.type}`, false, undefined],
      [`process ${event.type}`, true, "UnprocessableEvent"],
      ["process", true, "UnprocessableEvent"],
    ]);
    expect(spans.map(({ traceId, parentSpanId }) => [traceId, parentSpanId])).toEqual(spans.map(() => [trace, publisher]));
    expect(lines.map((line) => [line["trace_id"], line["span_id"]])).toEqual(spans.map(({ spanId }) => [trace, spanId]));
    expect(store.raw()).not.toContain("example.com");
  });
});
