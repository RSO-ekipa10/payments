import { status } from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contextOf } from "../../src/adapters/tracing/consumed.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { TradingClient } from "../../src/adapters/trading/trading-client.js";
import { TradingGrpcClient } from "../../src/adapters/trading/trading-grpc-client.js";
import type { Trading } from "../../src/usecases/ports.js";
import { GrpcTrading, problem } from "../support/grpc-trading.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";
import { StubServer } from "../support/stub-server.js";
import { startTraceStore } from "../support/traces.js";

// One debit in a trace, over both transports: the same picture, whichever is switched on.

const debit = { withdrawalId: "018f3c1e-7a00-7000-8000-000000000001", tenantId: TENANT_A, userId: "private-user", amount: 987_654, correlationId: "private-corr" };
const POLICY = { timeoutMs: 5000, attempts: 3, retryInitialMs: 1, retryMaxMs: 5, tokens: { token: () => Promise.resolve("secret-token"), forget: () => undefined } };

/** Trading, which answers with these in turn, and a client to it. */
interface Neighbour {
  client: Trading;
  answer: (...answers: ("busy" | "too few" | "debited")[]) => void;
  /** The `traceparent` of each call that came. */
  traceparents: () => unknown[];
  stop: () => Promise<void> | void;
}

const TRANSPORTS: Record<"gRPC" | "REST", () => Promise<Neighbour>> = {
  gRPC: async () => {
    const server = new GrpcTrading();
    await server.start();
    server.credits = 1_000_000;
    const client = new TradingGrpcClient({ ...POLICY, address: `127.0.0.1:${server.port}` });
    const answers = {
      busy: { code: status.UNAVAILABLE, details: "no private-user today" },
      "too few": problem(status.FAILED_PRECONDITION, "insufficient_credits"),
      debited: { reply: { withdrawal_id: debit.withdrawalId, status: "DEBIT_STATUS_DEBITED", amount: debit.amount } },
    };
    return {
      client,
      answer: (...kinds) => (server.answers = kinds.map((kind) => answers[kind])),
      traceparents: () => server.received.map(({ metadata }) => metadata("traceparent")),
      stop: () => (client.close(), server.stop()),
    };
  },
  REST: async () => {
    const server = new StubServer();
    await server.start();
    const answers = {
      busy: { status: 503, json: { code: "busy", detail: "no private-user today" } },
      "too few": { status: 409, json: { code: "insufficient_credits" } },
      debited: { status: 200, json: { status: "debited" } },
    };
    return {
      client: new TradingClient({ ...POLICY, baseUrl: server.url }),
      answer: (...kinds) => server.answerInTurn(...kinds.map((kind) => answers[kind])),
      traceparents: () => server.received.map(({ headers }) => headers["traceparent"]),
      stop: () => server.stop(),
    };
  },
};

/** What the spans of a call say about its answers. */
const SAYS = {
  gRPC: {
    common: { "rpc.system": "grpc", "rpc.service": "chance.trading.v1.Debits", "rpc.method": "DebitCredits" },
    name: "chance.trading.v1.Debits/DebitCredits",
    busy: { "rpc.grpc.status_code": 14, "error.type": "UNAVAILABLE" },
    "too few": { "rpc.grpc.status_code": 9, "error.type": "FAILED_PRECONDITION" },
    debited: { "rpc.grpc.status_code": 0 },
  },
  REST: {
    common: { "http.request.method": "POST", "server.address": "127.0.0.1", "server.port": expect.any(Number) as number },
    name: "POST 127.0.0.1",
    busy: { "http.response.status_code": 503, "error.type": "503" },
    "too few": { "http.response.status_code": 409, "error.type": "409" },
    debited: { "http.response.status_code": 200 },
  },
};

describe.each(["gRPC", "REST"] as const)("a debit over %s in a trace", (transport) => {
  const says = SAYS[transport];
  let store: Awaited<ReturnType<typeof startTraceStore>>;
  let tracing: Tracing;
  let trading: Neighbour;
  const start = async (endpoint: string | null) => {
    tracing = await startTracing({ service: "payments", version: "test", endpoint, tenantOf: () => null, logger: new RecordingLogger() });
  };
  beforeEach(async () => {
    store = await startTraceStore();
    trading = await TRANSPORTS[transport]();
    await start(store.url);
  });
  afterEach(async () => {
    await trading.stop();
    await tracing.stop();
    await store.close();
  });

  it("has a span for each attempt, which trading goes on from, with the status and nothing of the debit", async () => {
    trading.answer("busy", "debited");
    await expect(inSpan("request", {}, () => trading.client.debit(debit))).resolves.toEqual({ kind: "debited" });
    await tracing.stop();

    const [first, second, request, ...others] = store.spans();
    expect(others).toEqual([]);
    const attempt = { name: says.name, kind: "client", traceId: request?.traceId, parentSpanId: request?.spanId };
    expect(first).toMatchObject({ ...attempt, failed: true });
    expect(first?.attributes).toEqual({ ...says.common, ...says.busy });
    expect(second).toMatchObject({ ...attempt, failed: false });
    expect(second?.attributes).toEqual({ ...says.common, ...says.debited });
    expect(trading.traceparents()).toEqual([first, second].map((span) => `00-${request?.traceId}-${span?.spanId}-01`));
    expect(store.raw()).not.toMatch(/private|secret|98765|000000000001/);
  });

  it("shows trading's refusal for too few credits as what it is, a refused call", async () => {
    trading.answer("too few");
    await expect(inSpan("request", {}, () => trading.client.debit(debit))).resolves.toEqual({ kind: "insufficient" });
    await tracing.stop();

    const [refused, request] = store.spans();
    expect(refused).toMatchObject({ failed: true, attributes: says["too few"] });
    expect(request).toMatchObject({ name: "request", failed: false });
  });

  it("has no span and sends no trace outside one", async () => {
    trading.answer("debited");
    await trading.client.debit(debit);
    await tracing.stop();

    expect(store.spans()).toEqual([]);
    expect(trading.traceparents()).toEqual([undefined]);
  });

  it("hands the caller's trace on as it came when the service sends none", async () => {
    await tracing.stop();
    await start(null);
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const caller = contextOf(traceparent);
    trading.answer("debited");
    await inSpan("request", {}, () => trading.client.debit(debit), caller ?? undefined);

    expect(trading.traceparents()).toEqual([traceparent]);
  });
});
