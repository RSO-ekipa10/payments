import { trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { processInTrace } from "../../src/adapters/tracing/consumed.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { withdrawalRefundedHandler } from "../../src/usecases/consumers.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { runDueWork } from "../../src/usecases/jobs.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { RecordingLogger, TENANT_A, tenantCaller } from "../support/harness.js";
import { refunded, setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";
import { startTraceStore } from "../support/traces.js";

// What goes on after the answer, in the trace of the request that began it.

const MINUTE = 60_000;
let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let saga: Saga;

beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "payments", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
  saga = await setupSaga();
});
afterEach(async () => {
  await tracing.stop();
  await store.close();
});

const withdraw = async () => (await requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: "w", amount: 400 })).withdrawal;
const deposit = async () => (await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "d", amount: 400 })).deposit;
const work = (afterMs = 0) => {
  saga.clock.advanceMs(afterMs);
  return runDueWork(saga.deps, 20);
};
const publish = () => new OutboxRelay({ store: saga.store, publisher: saga.publisher, clock: saga.clock, logger: saga.logger, pollMs: 10 }).runOnce();

/** Every span received, "name < the name of its parent"; and that all of them are in one trace. */
function picture(): string[] {
  const spans = store.spans();
  expect(new Set(spans.map(({ traceId }) => traceId)).size).toBe(1);
  return spans.map(({ name, parentSpanId }) => `${name} < ${spans.find(({ spanId }) => spanId === parentSpanId)?.name ?? "none"}`);
}

describe("the trace of a withdrawal", () => {
  it("has the repeated debit, each step of the payout and the event, however much later they come", async () => {
    saga.trading.loseNextAnswers();
    await inSpan("request", {}, withdraw);
    await work(MINUTE);
    expect(saga.withdrawals()[0]?.status).toBe("debited");
    saga.provider.settlePayouts();
    await work(MINUTE);
    expect(saga.withdrawals()[0]?.status).toBe("paid_out");
    await publish();
    await tracing.stop();

    expect(picture()).toEqual([
      "request < none",
      "debit retry < request",
      "payout < request",
      "payout < request",
      "publish si.chance.payments.WithdrawalSucceeded.v1 < payout",
    ]);
    expect(store.spans().find(({ name }) => name === "debit retry")).toMatchObject({ kind: "internal", failed: false, attributes: { "tenant.id": TENANT_A } });
  });

  it("has the payout that a runtime key declines, which happens while the job still claims", async () => {
    saga.settings.payoutsFail = true;
    await inSpan("request", {}, withdraw);
    await work();
    await publish();
    await tracing.stop();

    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed", reason: "forced" });
    expect(picture()).toEqual(["request < none", "payout < request", "publish si.chance.payments.WithdrawalFailed.v1 < payout"]);
  });

  it("ends with the refund, when trading hands the trace of the failure on", async () => {
    saga.settings.payoutsFail = true;
    const { id } = await inSpan("request", {}, withdraw);
    await work();
    await publish();
    const traceparent = saga.publisher.published[0]?.headers["traceparent"] ?? null;
    await processInTrace({ subject: "s", traceparent }, () => withdrawalRefundedHandler(saga.deps)(refunded(id)));
    await tracing.stop();

    expect(saga.withdrawals()[0]?.status).toBe("refunded");
    expect(picture()).toEqual([
      "request < none",
      "payout < request",
      "publish si.chance.payments.WithdrawalFailed.v1 < payout",
      "process < publish si.chance.payments.WithdrawalFailed.v1",
    ]);
  });

  it("ends with the refund also when trading's message names no trace", async () => {
    saga.settings.payoutsFail = true;
    const { id } = await inSpan("request", {}, withdraw);
    await work();
    await processInTrace({ subject: "s", traceparent: null }, () => withdrawalRefundedHandler(saga.deps)(refunded(id)));
    await tracing.stop();

    expect(saga.withdrawals()[0]?.status).toBe("refunded");
    expect(picture()).toEqual(["request < none", "payout < request", "refund < request"]);
  });
});

describe("the trace of a deposit", () => {
  it("has the looks at the provider that stand in for a lost webhook, and the event", async () => {
    const { providerSessionId } = await inSpan("request", {}, deposit);
    await work(MINUTE);
    saga.provider.pay(providerSessionId ?? "");
    await work(2 * MINUTE);
    await publish();
    await tracing.stop();

    expect(saga.deposits()[0]?.status).toBe("succeeded");
    expect(picture()).toEqual(["request < none", "deposit check < request", "deposit check < request", "publish si.chance.payments.DepositSucceeded.v1 < deposit check"]);
  });
});

describe("the background jobs", () => {
  it("have no span while nothing is due, nor for what was made without a trace, and finish that all the same", async () => {
    await work();
    await withdraw();
    await deposit();
    await work(MINUTE);
    saga.provider.settlePayouts();
    await work(MINUTE);
    await publish();
    await tracing.stop();

    expect(saga.withdrawals()[0]).toMatchObject({ status: "paid_out", traceparent: null });
    expect(store.spans()).toEqual([]);
  });

  it("mark a step that breaks as failed with the class of the error, log it in its trace, and go on with the next", async () => {
    const loggedIn: unknown[] = [];
    saga.logger.error = () => void loggedIn.push(trace.getActiveSpan()?.spanContext().spanId);
    await inSpan("request", {}, withdraw);
    await inSpan("other request", {}, deposit);
    saga.provider.failNext(new RangeError("a bug with user-1"), new PaymentProviderUnavailable("down"));
    await work(MINUTE);
    await tracing.stop();

    const steps = store.spans().filter(({ name }) => ["deposit check", "payout"].includes(name));
    expect(steps.map(({ name, failed, attributes }) => [name, failed, attributes["error.type"]])).toEqual([
      ["deposit check", true, "RangeError"],
      // Not a failure of the step: it knows what to do, and the call to the provider has a span of its own.
      ["payout", false, undefined],
    ]);
    expect(loggedIn).toEqual([steps[0]?.spanId]);
    expect(store.raw()).not.toContain("user-1");
  });
});
