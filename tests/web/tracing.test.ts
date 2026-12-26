import type { InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { refusedByFlag } from "../../src/web/problems.js";
import { RecordingLogger, TENANT_A, WEBHOOK_SECRET, createHarness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";
import { startTraceStore } from "../support/traces.js";

// The traces of the whole application, wired the way src/main.ts wires them.

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({ service: "payments", version: "test", endpoint: store.url, tenantOf: tenantOfRequest, refusedOnPurpose: refusedByFlag, logger: new RecordingLogger() });
  h = await createHarness({ tracing });
});
afterEach(async () => {
  await h.app.close();
  await tracing.stop();
  await store.close();
});

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;

const trader: TokenOptions = { sub: "private-user", roles: ["trader"], organization: [TENANT_A] };

async function post(url: string, options: { token?: TokenOptions; key?: string; amount?: number } = {}) {
  const headers = { ...(await h.bearer(options.token ?? trader)), "idempotency-key": options.key ?? "private-key-1" };
  const response = await h.app.inject({ method: "POST", url, headers, payload: { amount: options.amount ?? 2500 } });
  return { status: response.statusCode, body: response.json<{ id: string }>() };
}

/** Name, status, tenant and whether it failed, of every request's span so far. */
const requests = () =>
  store
    .spans()
    .filter(({ kind }) => kind === "server")
    .map(({ name, attributes, failed }) => [name, attributes["http.response.status_code"], attributes["tenant.id"], failed]);

describe("the traces of the application", () => {
  it("name the tenant of the checked token, and none without one", async () => {
    const { body } = await post("/v1/deposits");
    await h.app.inject({ method: "GET", url: `/v1/deposits/${body.id}`, headers: await h.bearer(trader) });
    await h.app.inject({ method: "GET", url: `/v1/deposits/${body.id}`, headers: { authorization: "Bearer forged" } });
    await h.webhook({ id: "evt_1", type: "any.type", data: { object: "checkout_session", id: h.provider.sessions()[0]?.id } }, { signature: "t=1,v1=00" });
    await tracing.stop();

    expect(requests()).toEqual([
      ["POST /v1/deposits", 201, TENANT_A, false],
      ["GET /v1/deposits/:id", 200, TENANT_A, false],
      ["GET /v1/deposits/:id", 401, undefined, false],
      ["POST /v1/webhooks/payment-provider", 401, undefined, false],
    ]);
  });

  it("show a request that a flag refuses with its 503, but not as a failure of the service", async () => {
    h.flags.turn("deposits", "off");
    await post("/v1/deposits");
    h.flags.turn("deposits", "on");
    h.provider.failNext(new PaymentProviderUnavailable("down"));
    await post("/v1/deposits");
    await tracing.stop();

    expect(requests()).toEqual([
      ["POST /v1/deposits", 503, TENANT_A, false],
      ["POST /v1/deposits", 503, TENANT_A, true],
    ]);
  });

  it("are named once in every log line of their request, the first and the last one included", async () => {
    const lines = async (request: InjectOptions) => {
      const from = h.logLines.length;
      await h.app.inject(request);
      return h.logLines.slice(from);
    };
    const refused = await lines({ method: "GET", url: "/v1/deposits/1", headers: { authorization: "Bearer forged" } });
    const unmatched = await lines({ method: "GET", url: "/nowhere" });
    await tracing.stop();

    expect([refused, unmatched].map((of) => of.map((line) => (JSON.parse(line) as { msg: string }).msg))).toEqual([
      ["incoming request", "A token was rejected", "request completed"],
      ["incoming request", "request completed"],
    ]);
    const spans = store.spans();
    [refused, unmatched].forEach((of, index) => {
      for (const line of of) {
        expect(JSON.parse(line)).toMatchObject({ trace_id: spans[index]?.traceId, span_id: spans[index]?.spanId });
        expect(line.match(/"trace_id"/g)).toHaveLength(1);
      }
    });
  });

  // Fastify runs no hook for these.
  it.each([
    ["a URL that does not decode", "/v1/deposits/%zz", 400],
    ["a path parameter that is too long", `/v1/deposits/${"x".repeat(5000)}`, 414],
  ])("have a finished span for %s", async (_case, url, status) => {
    const answer = await h.app.inject({ method: "GET", url, headers: { traceparent: TRACEPARENT } });
    await tracing.stop();

    expect(answer.statusCode).toBe(status);
    expect(store.spans()).toEqual([
      expect.objectContaining({ name: "GET", traceId: TRACE, parentSpanId: CALLER, attributes: { "http.request.method": "GET", "http.response.status_code": status }, failed: false }),
    ]);
  });

  it("hold no token, user, amount, key, signature, secret or query string", async () => {
    const { authorization } = await h.bearer(trader);
    const deposit = await post("/v1/deposits", { key: "private-key-1", amount: 987_654 });
    await post("/v1/withdrawals", { key: "private-key-2", amount: 987_653 });
    await h.app.inject({ method: "GET", url: `/v1/deposits/${deposit.body.id}?email=ana@example.com`, headers: { authorization } });
    const [session] = h.provider.sessions();
    h.provider.pay(session?.id ?? "");
    expect(await h.webhook({ id: "evt_1", type: "any.type", data: { object: "checkout_session", id: session?.id } })).toMatchObject({ status: 200, body: { status: "processed" } });
    await tracing.stop();

    expect(requests().map(([name]) => name)).toEqual(["POST /v1/deposits", "POST /v1/withdrawals", "GET /v1/deposits/:id", "POST /v1/webhooks/payment-provider"]);
    for (const planted of [authorization.slice("Bearer ".length), "Bearer", "private-", "98765", "v1=", WEBHOOK_SECRET, "example.com", "checkout/", deposit.body.id]) expect(store.raw()).not.toContain(planted);
  });
});
