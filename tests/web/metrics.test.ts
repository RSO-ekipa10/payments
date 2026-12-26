import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_TENANT, UNMATCHED_ROUTE, createMetrics } from "../../src/adapters/metrics/metrics.js";
import type { Metrics } from "../../src/adapters/metrics/metrics.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { TENANT_A, TENANT_B, createHarness } from "../support/harness.js";
import { requestsCounted } from "../support/metrics.js";
import type { TokenOptions } from "../support/tokens.js";

// The request metrics of the whole application: the money routes behind the token check, the provider's webhook
// behind its signature, the probes.

let metrics: Metrics;
let h: Awaited<ReturnType<typeof createHarness>>;

beforeAll(async () => {
  metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  h = await createHarness({ metrics });
});
afterAll(async () => {
  await h.app.close();
});

const trader: TokenOptions = { sub: "user-1", roles: ["trader"], organization: [TENANT_A] };
const counted = (labels: Record<string, string>): Promise<number> => requestsCounted(metrics.registry, labels);

async function post(url: string, key: string, body: unknown, token: TokenOptions | null = trader) {
  const headers = { "content-type": "application/json", "idempotency-key": key, ...(token === null ? {} : await h.bearer(token)) };
  return h.app.inject({ method: "POST", url, headers, payload: JSON.stringify(body) });
}

describe("the request metrics of payments", () => {
  it("counts a deposit under its route and the tenant of the trader's token", async () => {
    const response = await post("/v1/deposits", "metrics-1", { amount: 2500 });

    expect(response.statusCode).toBe(201);
    expect(await counted({ method: "POST", route: "/v1/deposits", status_code: "201", tenant: TENANT_A })).toBe(1);
  });

  it("keeps the tenants apart, and a repeat apart from the first request", async () => {
    const other: TokenOptions = { sub: "user-2", roles: ["trader"], organization: [TENANT_B] };
    expect((await post("/v1/deposits", "metrics-2", { amount: 500 }, other)).statusCode).toBe(201);
    expect((await post("/v1/deposits", "metrics-2", { amount: 500 }, other)).statusCode).toBe(200);

    expect(await counted({ route: "/v1/deposits", status_code: "201", tenant: TENANT_B })).toBe(1);
    expect(await counted({ route: "/v1/deposits", status_code: "200", tenant: TENANT_B })).toBe(1);
    expect(await counted({ route: "/v1/deposits", status_code: "200", tenant: TENANT_A })).toBe(0);
  });

  it("uses the template of the status routes: the id of a deposit or withdrawal is no label", async () => {
    const { id } = (await post("/v1/withdrawals", "metrics-3", { amount: 100 })).json<{ id: string }>();

    expect((await h.app.inject({ method: "GET", url: `/v1/withdrawals/${id}`, headers: await h.bearer(trader) })).statusCode).toBe(200);
    expect((await h.app.inject({ method: "GET", url: "/v1/deposits/018f3c1e-7a00-7000-8000-00000000dead", headers: await h.bearer(trader) })).statusCode).toBe(404);

    expect(await counted({ method: "GET", route: "/v1/withdrawals/:id", status_code: "200", tenant: TENANT_A })).toBe(1);
    expect(await counted({ method: "GET", route: "/v1/deposits/:id", status_code: "404", tenant: TENANT_A })).toBe(1);
    const text = await metrics.registry.metrics();
    expect(text).not.toContain(id);
    expect(text).not.toContain("00000000dead");
  });

  it("counts a request without a token as a 401 of no tenant", async () => {
    expect((await h.app.inject({ method: "GET", url: "/v1/withdrawals/some-id" })).statusCode).toBe(401);

    expect(await counted({ method: "GET", route: "/v1/withdrawals/:id", status_code: "401", tenant: NO_TENANT })).toBe(1);
  });

  it("counts a token without the role as a 403 of its tenant: the token itself passed the check", async () => {
    const response = await post("/v1/withdrawals", "metrics-4", { amount: 100 }, { ...trader, roles: [] });

    expect(response.statusCode).toBe(403);
    expect(await counted({ method: "POST", route: "/v1/withdrawals", status_code: "403", tenant: TENANT_A })).toBe(1);
  });

  it("counts a body the schema turns away as a 400 of the caller's tenant", async () => {
    expect((await post("/v1/deposits", "metrics-5", { amount: "2500" })).statusCode).toBe(400);

    expect(await counted({ method: "POST", route: "/v1/deposits", status_code: "400", tenant: TENANT_A })).toBe(1);
  });

  it("counts the provider's webhook under none, also the one that settles a tenant's deposit: it carries no user token", async () => {
    expect((await post("/v1/deposits", "metrics-6", { amount: 700 })).statusCode).toBe(201);
    const sessionId = h.provider.sessions().at(-1)?.id ?? "";
    h.provider.pay(sessionId);
    const event = { id: "evt_metrics_1", type: "checkout.session.completed", data: { object: "checkout_session", id: sessionId } };

    const settled = await h.webhook(event);
    const unsigned = await h.webhook(event, { signature: null });

    expect([settled.status, settled.body, unsigned.status]).toEqual([200, { status: "processed" }, 401]);
    expect(await counted({ method: "POST", route: "/v1/webhooks/payment-provider", status_code: "200", tenant: NO_TENANT })).toBe(1);
    expect(await counted({ method: "POST", route: "/v1/webhooks/payment-provider", status_code: "401", tenant: NO_TENANT })).toBe(1);
    expect(await counted({ route: "/v1/webhooks/payment-provider" })).toBe(2);
  });

  it("counts the probes under their own routes, the 503 of a draining service too", async () => {
    expect((await h.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    h.setDraining(true);
    expect((await h.app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    h.setDraining(false);

    expect(await counted({ method: "GET", route: "/health/live", status_code: "200", tenant: NO_TENANT })).toBe(1);
    expect(await counted({ method: "GET", route: "/health/ready", status_code: "503", tenant: NO_TENANT })).toBe(1);
  });

  it("serves no /metrics on the API port: a problem 404 like any unknown path, counted as unmatched", async () => {
    const response = await h.app.inject({ method: "GET", url: "/metrics" });

    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.body).not.toContain("http_requests_total");
    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: "404", tenant: NO_TENANT })).toBe(1);
  });

  it.each([
    ["does not decode", "/v1/deposits/%zz", 400],
    ["has too long an id", `/v1/withdrawals/${"9".repeat(101)}`, 414],
  ])("counts a URL that %s as unmatched and of no tenant, whoever asks: Fastify refuses it before any check", async (_case, url, status) => {
    expect((await h.app.inject({ method: "GET", url, headers: await h.bearer(trader) })).statusCode).toBe(status);

    expect(await counted({ method: "GET", route: UNMATCHED_ROUTE, status_code: String(status), tenant: NO_TENANT })).toBe(1);
    expect(await counted({ method: "GET", status_code: String(status) })).toBe(1);
  });

  it("answers the same when nothing records", async () => {
    const plain = await createHarness();

    expect((await plain.app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    expect((await plain.app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(404);
    await plain.app.close();
  });
});
