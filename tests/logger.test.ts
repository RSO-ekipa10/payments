import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { inSpan } from "../src/adapters/tracing/span.js";
import { startTracing } from "../src/adapters/tracing/tracing.js";
import { createLogger } from "../src/logger.js";
import { startTraceStore } from "./support/traces.js";

function lines() {
  const written: string[] = [];
  const logger = createLogger("info", "c0ffee", new Writable({ write: (chunk: Buffer, _encoding, done) => (written.push(chunk.toString("utf8")), done()) }));
  return { logger, last: () => JSON.parse(written.at(-1) ?? "null") as Record<string, unknown> };
}

describe("the logger", () => {
  it("names the service and its version in every line, a child's too", () => {
    const { logger, last } = lines();
    logger.info("started");
    expect(last()).toMatchObject({ service: "payments", version: "c0ffee", msg: "started" });
    logger.child({ reqId: "1" }).info("incoming request");
    expect(last()).toMatchObject({ service: "payments", version: "c0ffee", reqId: "1" });
  });

  it("logs the error of an idle connection without the client the pool hangs on it", () => {
    const { logger, last } = lines();
    logger.error({ err: Object.assign(new Error("terminating connection"), { code: "57P01", client: { user: "payments", secretKey: 4711 } }) }, "An idle database connection failed");

    expect(last()).toMatchObject({ err: { type: "Error", message: "terminating connection", code: "57P01", stack: expect.any(String) } });
    expect(JSON.stringify(last())).not.toContain("4711");
  });

  it("logs a thrown value that is no error as it is", () => {
    const { logger, last } = lines();
    logger.warn({ err: "broken" }, "odd");
    expect(last()).toMatchObject({ err: "broken" });
  });

  it("names the trace in a line written inside one, without being told, and in no other", async () => {
    const store = await startTraceStore();
    const { logger, last } = lines();
    const tracing = await startTracing({ service: "payments", version: "c0ffee", endpoint: store.url, tenantOf: () => null, logger });
    await inSpan("work", {}, () => Promise.resolve(logger.info({ job: "payout" }, "inside")));
    const inside = last();
    logger.info("outside");
    await tracing.stop();
    await store.close();

    const [span] = store.spans();
    expect(inside).toMatchObject({ job: "payout", msg: "inside", trace_id: span?.traceId, span_id: span?.spanId });
    expect(last()).toEqual(expect.not.objectContaining({ trace_id: expect.anything() }));
  });
});
