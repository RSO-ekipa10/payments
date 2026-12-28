import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { responseErrors } from "../support/contracts.js";
import { TENANT_A, TENANT_B, createHarness } from "../support/harness.js";
import type { TokenOptions } from "../support/tokens.js";

type Harness = Awaited<ReturnType<typeof createHarness>>;
let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.app.close();
});

const PROBLEM = "application/problem+json";
const trader: TokenOptions = { sub: "user-1", roles: ["trader"], organization: [TENANT_A] };

interface Call {
  /** null: no Authorization header. */
  token?: TokenOptions | null;
  /** null: no Idempotency-Key header. */
  key?: string | null;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as it is, instead of `body`. */
  raw?: string;
}

async function post(url: string, call: Call = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...(call.token === null ? {} : await h.bearer(call.token ?? trader)) };
  if (call.key !== null) headers["idempotency-key"] = call.key ?? "deposit-key-1";
  const response = await h.app.inject({ method: "POST", url, headers, payload: call.raw ?? JSON.stringify(call.body ?? { amount: 2500 }) });
  return { status: response.statusCode, headers: response.headers, body: response.json<Record<string, any>>() };
}

async function get(url: string, token: TokenOptions | null = trader) {
  const response = await h.app.inject({ method: "GET", url, headers: token === null ? {} : await h.bearer(token) });
  return { status: response.statusCode, headers: response.headers, body: response.json<Record<string, any>>() };
}

describe("POST /v1/deposits", () => {
  it("starts a deposit: 201, its status link and the payment page, in the contract's shape", async () => {
    const response = await post("/v1/deposits");

    expect(response.status).toBe(201);
    expect(response.headers["location"]).toBe(`/v1/deposits/${response.body["id"]}`);
    expect(response.body).toMatchObject({ userId: "user-1", amount: 2500, status: "pending", failureReason: null, completedAt: null });
    expect(response.body["checkoutUrl"]).toBe(h.provider.sessions()[0]?.url);
    expect(Object.keys(response.body).sort()).toEqual(["amount", "checkoutUrl", "completedAt", "createdAt", "expiresAt", "failureReason", "id", "status", "updatedAt", "userId"]);
    expect(responseErrors("/v1/deposits", "post", 201, response.body)).toEqual([]);
  });

  it("answers a repeat with 200 and the same deposit, and the key with another body with 409", async () => {
    const first = await post("/v1/deposits");

    const repeat = await post("/v1/deposits");
    const other = await post("/v1/deposits", { body: { amount: 2501 } });

    expect(repeat.status).toBe(200);
    expect(repeat.headers["location"]).toBeUndefined();
    expect(repeat.body["id"]).toBe(first.body["id"]);
    expect(responseErrors("/v1/deposits", "post", 200, repeat.body)).toEqual([]);
    expect(other.status).toBe(422);
    expect(other.headers["content-type"]).toContain(PROBLEM);
    expect(other.body).toMatchObject({ status: 422, code: "idempotency_key_reused" });
    expect(responseErrors("/v1/deposits", "post", 422, other.body)).toEqual([]);
  });

  it("answers a sixth unpaid deposit of a user with 409 too_many_open_deposits", async () => {
    for (let n = 1; n <= 5; n += 1) expect((await post("/v1/deposits", { key: `open-${n}` })).status).toBe(201);
    const sixth = await post("/v1/deposits", { key: "open-6" });
    expect(sixth.status).toBe(409);
    expect(sixth.headers["content-type"]).toContain(PROBLEM);
    expect(sixth.body).toMatchObject({ code: "too_many_open_deposits", type: "urn:chance:problem:too-many-open-deposits" });
    expect(responseErrors("/v1/deposits", "post", 409, sixth.body)).toEqual([]);
  });

  it.each([
    ["/v1/deposits", "too_many_deposits", "too-many-deposits", 201],
    ["/v1/withdrawals", "too_many_withdrawals", "too-many-withdrawals", 202],
  ] as const)("answers one more than an hour allows on %s with 429 %s and the wait", async (url, code, type, made) => {
    await h.app.close();
    h = await createHarness({ perHour: { perUser: 2, perTenant: 500 } });
    for (const key of ["one", "two"]) expect((await post(url, { key })).status).toBe(made);
    const third = await post(url, { key: "three" });
    expect(third.status).toBe(429);
    expect(third.headers["content-type"]).toContain(PROBLEM);
    expect(third.headers["retry-after"]).toBe("3600");
    expect(third.body).toMatchObject({ code, type: `urn:chance:problem:${type}` });
    expect(responseErrors(url, "post", 429, third.body)).toEqual([]);
  });

  it("lets a tenant admin deposit too", async () => {
    expect((await post("/v1/deposits", { token: { ...trader, roles: ["tenant-admin"] } })).status).toBe(201);
  });

  it.each([
    ["an amount as text", { body: { amount: "2500" } }, "amount"],
    ["a fraction", { body: { amount: 12.5 } }, "amount"],
    ["no amount", { body: {} }, "amount"],
    ["a field more", { body: { amount: 2500, currency: "EUR" } }, "currency"],
    ["a list", { body: [2500] }, "body"],
    ["no Idempotency-Key", { key: null }, "Idempotency-Key"],
    ["an Idempotency-Key with a space", { key: "two words" }, "Idempotency-Key"],
  ])("answers 400 naming the field for %s, and stores nothing", async (_case, call: Call, field) => {
    const response = await post("/v1/deposits", call);

    expect(response.status).toBe(400);
    expect(response.headers["content-type"]).toContain(PROBLEM);
    expect(response.body).toMatchObject({ code: "validation_failed", errors: [expect.objectContaining({ field })] });
    expect(responseErrors("/v1/deposits", "post", 400, response.body)).toEqual([]);
    expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toEqual([]);
  });

  it("answers 400 for a body that is no JSON and for an empty one", async () => {
    expect((await post("/v1/deposits", { raw: "{amount: 1" })).status).toBe(400);
    expect((await post("/v1/deposits", { raw: "" })).status).toBe(400);
  });

  it("answers 401 without a token, and 403 without the role or a tenant, before it reads the body", async () => {
    const broken = { raw: "{not json" };
    const unauthenticated = await post("/v1/deposits", { ...broken, token: null });
    const viewer = await post("/v1/deposits", { ...broken, token: { ...trader, roles: [] } });
    // The trader role exists only inside an organization (token contract v2); this one's alias is no tenant id.
    const homeless = await post("/v1/deposits", { ...broken, token: { ...trader, organization: ["acme"] } });

    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers["www-authenticate"]).toBe("Bearer");
    expect(viewer.body).toMatchObject({ status: 403, code: "forbidden" });
    expect(homeless.body).toMatchObject({ status: 403, code: "no_tenant" });
    for (const response of [unauthenticated, viewer, homeless]) expect(responseErrors("/v1/deposits", "post", response.status, response.body)).toEqual([]);
  });

  it("takes the tenant from the token alone: a trader of tenant B deposits in tenant B", async () => {
    const response = await post("/v1/deposits", { token: { ...trader, organization: [TENANT_B] } });

    expect(response.status).toBe(201);
    expect(h.store.snapshot().tenants.get(TENANT_B)?.deposits.map((deposit) => deposit.id)).toEqual([response.body["id"]]);
    expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toEqual([]);
  });

  it("answers 503 tenant_not_ready with Retry-After for a tenant whose schema is not made yet", async () => {
    const response = await post("/v1/deposits", { token: { ...trader, organization: ["018f3c1e-7a00-7000-8000-0000000000cc"] } });

    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("5");
    expect(response.body).toMatchObject({ code: "tenant_not_ready" });
  });

  it("answers 503 provider_unavailable with Retry-After while the provider is down, and the deposit waits without a link", async () => {
    h.provider.failNext(new PaymentProviderUnavailable("down"));

    const response = await post("/v1/deposits");

    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("10");
    expect(response.body).toMatchObject({ code: "provider_unavailable" });
    expect(responseErrors("/v1/deposits", "post", 503, response.body)).toEqual([]);
    expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toEqual([expect.objectContaining({ status: "pending", checkoutUrl: null })]);
  });

  it("answers 503 overloaded with too many requests in progress, storing nothing, and the same key works later", async () => {
    await h.app.close();
    h = await createHarness({ load: { maxInFlight: 1 } });
    let answer: () => void = () => undefined;
    const create = h.provider.createCheckoutSession.bind(h.provider);
    h.provider.createCheckoutSession = async (input) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return create(input);
    };
    const slow = post("/v1/deposits", { key: "slow" });
    await vi.waitFor(() => expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toHaveLength(1));

    const refused = await post("/v1/deposits", { key: "refused" });
    expect(refused).toMatchObject({ status: 503, headers: { "retry-after": "2" }, body: { code: "overloaded" } });
    expect(responseErrors("/v1/deposits", "post", 503, refused.body)).toEqual([]);
    for (const probe of ["startup", "ready", "live"]) expect((await get(`/health/${probe}`, null)).status, probe).toBe(200);
    expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toHaveLength(1);

    answer();
    expect((await slow).status).toBe(201);
    h.provider.createCheckoutSession = create;
    expect((await post("/v1/deposits", { key: "refused" })).status).toBe(201);
  });

  it("answers 429 to an organization with its share in progress, storing nothing, and serves the others", async () => {
    await h.app.close();
    h = await createHarness({ load: { maxInFlight: 2 } });
    let answer: () => void = () => undefined;
    const create = h.provider.createCheckoutSession.bind(h.provider);
    h.provider.createCheckoutSession = async (input) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return create(input);
    };
    const slow = post("/v1/deposits", { key: "slow" });
    await vi.waitFor(() => expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toHaveLength(1));

    const refused = await post("/v1/deposits", { key: "refused", token: { ...trader, sub: "user-2" } });
    expect(refused).toMatchObject({ status: 429, headers: { "retry-after": "2" }, body: { code: "tenant_busy" } });
    expect(responseErrors("/v1/deposits", "post", 429, refused.body)).toEqual([]);
    expect(h.store.snapshot().tenants.get(TENANT_A)?.deposits).toHaveLength(1);
    expect(await get("/v1/deposits/018f3c1e-7a00-7000-8000-000000000404", { ...trader, organization: [TENANT_B] })).toMatchObject({ status: 404 });

    answer();
    expect((await slow).status).toBe(201);
  });
});

describe.each(["deposits", "withdrawals"] as const)("POST /v1/%s while they are paused", (flag) => {
  const url = `/v1/${flag}`;

  it("answers 503 with a code of its own and Retry-After, in the contract's shape", async () => {
    h.flags.turn(flag, "off");
    const response = await post(url);

    expect(response).toMatchObject({ status: 503, headers: { "retry-after": "300" }, body: { code: `${flag}_paused`, instance: url } });
    expect(response.headers["content-type"]).toContain(PROBLEM);
    expect(response.headers["location"]).toBeUndefined();
    expect(responseErrors(url, "post", 503, response.body)).toEqual([]);
  });

  it("goes by the organization of the token, whatever the request says", async () => {
    h.flags.turn(flag, "off", TENANT_A);
    const claims = { "x-tenant-id": TENANT_B, tenant: TENANT_B, ...(await h.bearer(trader)) };
    const response = await h.app.inject({ method: "POST", url: `${url}?tenant=${TENANT_B}`, headers: { ...claims, "idempotency-key": "k" }, payload: { amount: 100 } });

    expect(response.json()).toMatchObject({ code: `${flag}_paused` });
    expect((await post(url, { token: { ...trader, organization: [TENANT_B] } })).status).toBeLessThan(300);
  });
});

describe("GET /v1/deposits/{id}", () => {
  it("shows the caller's own deposit as it is now", async () => {
    const created = await post("/v1/deposits");

    const response = await get(`/v1/deposits/${String(created.body["id"]).toUpperCase()}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(created.body);
    expect(responseErrors("/v1/deposits/{id}", "get", 200, response.body)).toEqual([]);
  });

  it("answers 404 for another user's or tenant's deposit and an unknown id, and 400 for an id that is none", async () => {
    const id = String((await post("/v1/deposits")).body["id"]);

    const answers = [
      await get(`/v1/deposits/${id}`, { ...trader, sub: "user-2" }),
      await get(`/v1/deposits/${id}`, { ...trader, organization: [TENANT_B] }),
      await get("/v1/deposits/018f3c1e-7a00-7000-8000-000000000404"),
    ];
    const badId = await get("/v1/deposits/12345");

    for (const response of answers) {
      expect(response.body).toMatchObject({ status: 404, code: "deposit_not_found" });
      expect(responseErrors("/v1/deposits/{id}", "get", 404, response.body)).toEqual([]);
    }
    expect(badId.body).toMatchObject({ status: 400, errors: [{ field: "id", message: "must be a UUID" }] });
  });

  it("answers 401 without a token", async () => {
    expect((await get("/v1/deposits/018f3c1e-7a00-7000-8000-000000000404", null)).status).toBe(401);
  });
});

describe("POST /v1/withdrawals", () => {
  const withdraw = (call: Call = {}) => post("/v1/withdrawals", { key: "withdrawal-key-1", body: { amount: 300 }, ...call });
  const stored = (tenantId = TENANT_A) => h.store.snapshot().tenants.get(tenantId)?.withdrawals ?? [];

  it("accepts it once trading debited: 202, its status link, in the contract's shape", async () => {
    const response = await withdraw();

    expect(response.status).toBe(202);
    expect(response.headers["location"]).toBe(`/v1/withdrawals/${response.body["id"]}`);
    expect(response.body).toMatchObject({ userId: "user-1", amount: 300, status: "debited", reason: null, completedAt: null });
    expect(Object.keys(response.body).sort()).toEqual(["amount", "completedAt", "createdAt", "id", "reason", "status", "updatedAt", "userId"]);
    expect(responseErrors("/v1/withdrawals", "post", 202, response.body)).toEqual([]);
  });

  it("accepts it as requested when trading's answer did not come", async () => {
    h.trading.answerNext({ kind: "unknown", reason: "lost" });
    const response = await withdraw();
    expect(response.status).toBe(202);
    expect(response.body["status"]).toBe("requested");
  });

  it("answers 409 insufficient_credits that names the stored withdrawal and links to it", async () => {
    h.trading.setCredits(TENANT_A, "user-1", 10);

    const response = await withdraw();

    const [withdrawal] = stored();
    expect(response.status).toBe(409);
    expect(response.headers["content-type"]).toContain(PROBLEM);
    expect(response.body).toMatchObject({ code: "insufficient_credits", withdrawalId: withdrawal?.id });
    expect(response.headers["location"]).toBe(`/v1/withdrawals/${withdrawal?.id}`);
    expect(responseErrors("/v1/withdrawals", "post", 409, response.body)).toEqual([]);
    expect((await get(`/v1/withdrawals/${withdrawal?.id}`)).body).toMatchObject({ status: "rejected", reason: "insufficient_credits" });
  });

  it("answers 503 trading_unavailable with Retry-After when nothing could be sent to trading, naming the stored withdrawal", async () => {
    h.trading.answerNext({ kind: "not_sent", reason: "circuit open" });

    const response = await withdraw();

    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("10");
    expect(response.body).toMatchObject({ code: "trading_unavailable", withdrawalId: stored()[0]?.id });
    expect(responseErrors("/v1/withdrawals", "post", 503, response.body)).toEqual([]);
  });

  it("answers a repeat with 202 while the saga runs, with 200 once it has ended, and the key with another body with 409", async () => {
    const first = await withdraw();
    const running = await withdraw();
    await h.store.tenantTransaction(TENANT_A, async (repos) => {
      const current = await repos.withdrawals.get(String(first.body["id"]));
      if (current) await repos.withdrawals.save({ ...current, status: "paid_out", completedAt: h.clock.now() });
    });
    const ended = await withdraw();
    const other = await withdraw({ body: { amount: 301 } });

    expect([running.status, running.body["id"]]).toEqual([202, first.body["id"]]);
    expect([ended.status, ended.body["status"]]).toEqual([200, "paid_out"]);
    expect(responseErrors("/v1/withdrawals", "post", 200, ended.body)).toEqual([]);
    expect(other.body).toMatchObject({ status: 422, code: "idempotency_key_reused" });
    expect(other.body).not.toHaveProperty("withdrawalId");
    expect(h.trading.requests).toHaveLength(1);
  });

  it("answers 400 for a bad amount or key, and 401 or 403 before it reads the body", async () => {
    expect((await withdraw({ body: { amount: -5 } })).body).toMatchObject({ status: 400, errors: [expect.objectContaining({ field: "amount" })] });
    expect((await withdraw({ key: null })).body).toMatchObject({ status: 400, errors: [{ field: "Idempotency-Key", message: "is required" }] });
    expect((await withdraw({ token: null, raw: "{" })).status).toBe(401);
    expect((await withdraw({ token: { ...trader, roles: ["platform-admin"] }, raw: "{" })).status).toBe(403);
    expect(h.trading.requests).toEqual([]);
  });
});

describe("GET /v1/withdrawals/{id}", () => {
  it("shows the caller's own withdrawal, and nobody else's", async () => {
    const created = await post("/v1/withdrawals", { key: "w-1", body: { amount: 300 } });
    const id = String(created.body["id"]);

    const own = await get(`/v1/withdrawals/${id}`);
    const others = [await get(`/v1/withdrawals/${id}`, { ...trader, sub: "user-2" }), await get(`/v1/withdrawals/${id}`, { ...trader, organization: [TENANT_B] })];

    expect(own.status).toBe(200);
    expect(own.body).toEqual(created.body);
    expect(responseErrors("/v1/withdrawals/{id}", "get", 200, own.body)).toEqual([]);
    for (const response of others) expect(response.body).toMatchObject({ status: 404, code: "withdrawal_not_found" });
    expect((await get("/v1/withdrawals/not-a-uuid")).status).toBe(400);
  });
});

describe("GET /v1/exchange-rates", () => {
  const rates = { USD: 1.1742, GBP: 0.8731, CHF: 0.9318 };
  const publishedAt = new Date("2026-11-01T00:00:01.000Z");
  const store = () => h.store.repositories.exchangeRates.save({ rates, publishedAt, nextAt: new Date("2026-11-02T00:00:01.000Z") });

  it("shows any member the rates of the day", async () => {
    await store();
    for (const token of [trader, { ...trader, roles: ["tenant-admin"], organization: [TENANT_B] }]) {
      const response = await get("/v1/exchange-rates", token);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ base: "EUR", rates, publishedAt: publishedAt.toISOString() });
      expect(responseErrors("/v1/exchange-rates", "get", 200, response.body)).toEqual([]);
    }
  });

  it("answers 404 while there are none, and 401 or 403 without a member's token", async () => {
    expect((await get("/v1/exchange-rates")).body).toMatchObject({ status: 404, code: "exchange_rates_unknown" });

    await store();
    expect((await get("/v1/exchange-rates", null)).status).toBe(401);
    expect((await get("/v1/exchange-rates", { ...trader, roles: ["platform-admin"], organization: [] })).status).toBe(403);
  });
});
