import { describe, expect, it, vi } from "vitest";
import { RETRY_MAX_MS, handleDelivery, retryDelayMs } from "../../src/adapters/events/delivery.js";
import type { Delivery } from "../../src/adapters/events/delivery.js";
import { TenantNotReady, UnprocessableEvent } from "../../src/usecases/errors.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";

const event = {
  specversion: "1.0",
  id: "evt-1",
  type: "si.chance.tenants.TenantCreated.v1",
  source: "/chance/tenants",
  tenantid: TENANT_A,
  data: { tenantId: TENANT_A },
};

/** A message that notes how it was settled. */
function delivery(body: unknown, deliveryCount = 1) {
  const settled: string[] = [];
  const message: Delivery = {
    data: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)),
    subject: `chance.tenants.TenantCreated.${TENANT_A}`,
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
      expect(logger.lines.map((line) => line.level)).toEqual(["error"]);
    }
  });
});
