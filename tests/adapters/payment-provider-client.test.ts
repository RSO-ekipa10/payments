import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PaymentProviderClient } from "../../src/adapters/provider/payment-provider-client.js";
import type { PaymentProviderClientSettings } from "../../src/adapters/provider/payment-provider-client.js";
import { PaymentProviderKeyReused, PaymentProviderRejected, PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { TENANT_A } from "../support/harness.js";
import { StubServer, refusingUrl } from "../support/stub-server.js";

const KEY = "sk_test_only_in_this_file";
const DEPOSIT_ID = "018f3c1e-7a00-7000-8000-00000000d001";
const WITHDRAWAL_ID = "018f3c1e-7a00-7000-8000-00000000w001";
const SESSION = "cs_000000000000000000000007";
const PAYOUT = "po_000000000000000000000009";
// Three attempts with waits of a few milliseconds.
const QUICK = { timeoutMs: 5000, attempts: 3, retryInitialMs: 1, retryMaxMs: 5 };

const checkout = { depositId: DEPOSIT_ID, tenantId: TENANT_A, amount: 2500, successUrl: "https://chance.example/deposits/success", cancelUrl: "https://chance.example/deposits/cancelled" };
const payout = { withdrawalId: WITHDRAWAL_ID, tenantId: TENANT_A, userId: "user-7", amount: 1200 };

/** A session as the provider's contract describes it. */
const sessionJson = (changes: Record<string, unknown> = {}) => ({
  id: SESSION,
  object: "checkout_session",
  url: `http://pay.example/checkout/${SESSION}`,
  status: "open",
  amount: 2500,
  currency: "EUR",
  metadata: { tenantId: TENANT_A, depositId: DEPOSIT_ID },
  successUrl: checkout.successUrl,
  cancelUrl: checkout.cancelUrl,
  createdAt: "2026-12-01T09:00:00.000Z",
  expiresAt: "2026-12-01T09:30:00.000Z",
  ...changes,
});

const payoutJson = (changes: Record<string, unknown> = {}) => ({
  id: PAYOUT,
  object: "payout",
  status: "pending",
  amount: 1200,
  currency: "EUR",
  destination: "user-7",
  metadata: { tenantId: TENANT_A, withdrawalId: WITHDRAWAL_ID },
  failureReason: null,
  createdAt: "2026-12-01T09:00:00.000Z",
  settledAt: null,
  ...changes,
});

describe("PaymentProviderClient", () => {
  const provider = new StubServer();
  beforeAll(() => provider.start());
  afterAll(() => provider.stop());

  const client = (settings: Partial<PaymentProviderClientSettings> = {}) => new PaymentProviderClient({ baseUrl: provider.url, apiKey: KEY, ...QUICK, ...settings });
  const failureOf = (call: Promise<unknown>) => call.then(() => expect.fail("the call should have failed"), (error: unknown) => error);

  it("opens a checkout session with the key, the deposit id as Idempotency-Key and the configured return addresses", async () => {
    provider.answer({ status: 201, json: sessionJson() });

    const session = await client().createCheckoutSession(checkout);

    expect(session).toEqual({
      id: SESSION,
      url: `http://pay.example/checkout/${SESSION}`,
      status: "open",
      amount: 2500,
      expiresAt: new Date("2026-12-01T09:30:00.000Z"),
      metadata: { tenantId: TENANT_A, depositId: DEPOSIT_ID },
    });
    const [request] = provider.received;
    expect(request).toMatchObject({ method: "POST", path: "/v1/checkout-sessions" });
    expect(request?.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "idempotency-key": DEPOSIT_ID, "content-type": "application/json" });
    expect(JSON.parse(request?.body ?? "null")).toEqual({
      amount: 2500,
      currency: "EUR",
      metadata: { tenantId: TENANT_A, depositId: DEPOSIT_ID },
      successUrl: checkout.successUrl,
      cancelUrl: checkout.cancelUrl,
    });
  });

  it("takes the 200 of a repeated key like the 201 of the first call, in the state the session is in now", async () => {
    provider.answer({ status: 200, json: sessionJson({ status: "completed" }) });
    expect((await client().createCheckoutSession(checkout)).status).toBe("completed");
  });

  it("reads a session back with its id encoded and no Idempotency-Key, and answers null for one the provider does not know", async () => {
    provider.answer((request) => (request.path === `/v1/checkout-sessions/${SESSION}` ? { status: 200, json: sessionJson({ status: "declined" }) } : { status: 404, json: { code: "session_not_found" } }));

    expect((await client().getCheckoutSession(SESSION))?.status).toBe("declined");
    expect(provider.received[0]?.headers["idempotency-key"]).toBeUndefined();
    expect(await client().getCheckoutSession("cs/../x ?y")).toBeNull();
    expect(provider.received[1]?.path).toBe("/v1/checkout-sessions/cs%2F..%2Fx%20%3Fy");
  });

  it("leaves the session's end empty when the provider sent none or no date", async () => {
    provider.answer({ status: 200, json: sessionJson({ expiresAt: "soon" }) });
    expect((await client().getCheckoutSession(SESSION))?.expiresAt).toBeNull();
    provider.answer({ status: 200, json: sessionJson({ expiresAt: undefined }) });
    expect((await client().getCheckoutSession(SESSION))?.expiresAt).toBeNull();
  });

  it("sends a payout with the withdrawal id as Idempotency-Key and the user id as its destination", async () => {
    provider.answer({ status: 201, json: payoutJson() });

    expect(await client().createPayout(payout)).toEqual({
      id: PAYOUT,
      status: "pending",
      amount: 1200,
      destination: "user-7",
      metadata: { tenantId: TENANT_A, withdrawalId: WITHDRAWAL_ID },
      failureReason: null,
    });
    expect(provider.received[0]?.headers["idempotency-key"]).toBe(WITHDRAWAL_ID);
    expect(JSON.parse(provider.received[0]?.body ?? "null")).toEqual({
      amount: 1200,
      currency: "EUR",
      destination: "user-7",
      metadata: { tenantId: TENANT_A, withdrawalId: WITHDRAWAL_ID },
    });
  });

  it("reads a payout back: paid, failed with its reason, and null once the provider forgot it", async () => {
    provider.answer({ status: 200, json: payoutJson({ status: "paid", settledAt: "2026-12-01T09:00:02.000Z" }) });
    expect(await client().getPayout(PAYOUT)).toMatchObject({ status: "paid", failureReason: null });
    provider.answer({ status: 200, json: payoutJson({ status: "failed", failureReason: "declined" }) });
    expect(await client().getPayout(PAYOUT)).toMatchObject({ status: "failed", failureReason: "declined" });
    provider.answer({ status: 404, json: { code: "payout_not_found" } });
    expect(await client().getPayout(PAYOUT)).toBeNull();
  });

  // null refunds a withdrawal or fails a deposit, so only the provider's own word may lead to it.
  it.each([
    ["no route of that name, as with a wrong base URL", { status: 404, json: { code: "not_found" } }],
    ["the page of a proxy", { status: 404 }],
    ["another object's code", { status: 404, json: { code: "event_not_found" } }],
  ])("takes any other 404 to a read as a refusal: %s", async (_case, answer) => {
    provider.answer(answer);
    for (const read of [client().getPayout(PAYOUT), client().getCheckoutSession(SESSION)]) {
      const error = await failureOf(read);
      expect(error).toBeInstanceOf(PaymentProviderRejected);
      expect(error).toMatchObject({ status: 404 });
    }
  });

  it("names a reused Idempotency-Key apart from other refusals, and sends either only once", async () => {
    provider.answer({ status: 409, json: { code: "idempotency_key_reused", detail: "the body differs" } });
    const reused = await failureOf(client().createPayout(payout));
    expect(reused).toBeInstanceOf(PaymentProviderKeyReused);
    expect(provider.received).toHaveLength(1);

    provider.answer({ status: 409, json: { code: "session_not_open" } });
    const other = await failureOf(client().createPayout(payout));
    expect(other).not.toBeInstanceOf(PaymentProviderKeyReused);
    expect(other).toMatchObject({ status: 409, code: "session_not_open" });
    expect(provider.received).toHaveLength(1);
  });

  it.each([400, 401, 403, 413, 415])("takes %i as a refusal with its status and code, without another attempt", async (status) => {
    provider.answer({ status, json: { code: "nope", detail: "because" } });
    const error = await failureOf(client().createCheckoutSession(checkout));
    expect(error).toBeInstanceOf(PaymentProviderRejected);
    expect(error).toMatchObject({ status, code: "nope" });
    expect(provider.received).toHaveLength(1);
  });

  it("takes a 404 to a create call as a refusal, and a refusal without a problem body as one without a code", async () => {
    provider.answer({ status: 404 });
    expect(await failureOf(client().createPayout(payout))).toMatchObject({ status: 404, code: null });
  });

  it("keeps the API key out of every error", async () => {
    provider.answer({ status: 401, json: { code: "unauthorized", detail: "wrong key" } });
    const refused = (await failureOf(client().getPayout(PAYOUT))) as Error;
    provider.answer({ status: 500 });
    const down = (await failureOf(client().getPayout(PAYOUT))) as Error;

    for (const error of [refused, down]) {
      expect(error.message).not.toContain(KEY);
      expect(String(error.cause)).not.toContain(KEY);
    }
  });

  it.each([
    ["payout", WITHDRAWAL_ID, payoutJson(), (it: PaymentProviderClient) => it.createPayout(payout)],
    ["checkout session", DEPOSIT_ID, sessionJson(), (it: PaymentProviderClient) => it.createCheckoutSession(checkout)],
  ])("tries to create a %s again after a 503 and a 429, with the same Idempotency-Key and body on every attempt", async (_what, key, made, create) => {
    provider.answerInTurn({ status: 503, json: { code: "capacity_exceeded" }, headers: { "retry-after": "0" } }, { status: 429, json: { code: "rate_limited" } }, { status: 201, json: made });

    expect((await create(client())).id).toBe(made.id);
    expect(provider.received.map((request) => request.headers["idempotency-key"])).toEqual([key, key, key]);
    expect(new Set(provider.received.map((request) => request.body))).toHaveLength(1);
  });

  it("does not wait for a Retry-After that is longer than the whole call may take", async () => {
    provider.answer({ status: 503, json: { code: "capacity_exceeded" }, headers: { "retry-after": "60" } });

    await expect(client().createPayout(payout)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    expect(provider.received).toHaveLength(1);
  });

  it("is unavailable for a call over the limit of calls at the same time, sending nothing", async () => {
    provider.answer(() => null);
    const narrow = client({ maxConcurrent: 1, timeoutMs: 1000, attempts: 1 });
    const slow = failureOf(narrow.getPayout(PAYOUT));

    const refused = await failureOf(narrow.createPayout(payout));

    expect(refused).toBeInstanceOf(PaymentProviderUnavailable);
    expect((refused as Error).message).toContain("too many calls at the same time");
    await slow;
    expect(provider.received).toHaveLength(1);
  });

  it("is unavailable once every attempt failed: 5xx, a refused connection, no answer in time", async () => {
    provider.answer({ status: 502 });
    await expect(client().getPayout(PAYOUT)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    expect(provider.received).toHaveLength(3);

    await expect(client({ baseUrl: await refusingUrl() }).getPayout(PAYOUT)).rejects.toBeInstanceOf(PaymentProviderUnavailable);

    provider.answer(() => null);
    await expect(client({ timeoutMs: 300, attempts: 2 }).getPayout(PAYOUT)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    expect(provider.received).toHaveLength(2);
  });

  it("opens the circuit after failures in a row and then fails at once, sending nothing", async () => {
    provider.answer({ status: 500 });
    const fragile = client({ attempts: 1, breakerAfter: 2, breakerOpenMs: 60_000 });
    await expect(fragile.getCheckoutSession(SESSION)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    await expect(fragile.getCheckoutSession(SESSION)).rejects.toBeInstanceOf(PaymentProviderUnavailable);

    const open = await failureOf(fragile.createCheckoutSession(checkout));

    expect(open).toBeInstanceOf(PaymentProviderUnavailable);
    expect((open as Error).message).toContain("circuit open");
    expect(provider.received).toHaveLength(2);
  });

  it("does not count a refusal toward the circuit", async () => {
    provider.answer({ status: 400, json: { code: "validation_failed" } });
    const strict = client({ attempts: 1, breakerAfter: 1, breakerOpenMs: 60_000 });
    await expect(strict.createPayout(payout)).rejects.toBeInstanceOf(PaymentProviderRejected);
    await expect(strict.createPayout(payout)).rejects.toBeInstanceOf(PaymentProviderRejected);
    expect(provider.received).toHaveLength(2);
  });

  it.each([
    ["another object", { status: 200, json: { hello: "world" } }],
    ["an unknown status", { status: 200, json: sessionJson({ status: "refunded" }) }],
    ["a list", { status: 200, json: [sessionJson()] }],
    ["no JSON", { status: 200 }],
  ])("takes %s instead of a session as an unavailable provider", async (_case, reply) => {
    provider.answer(reply);
    await expect(client().getCheckoutSession(SESSION)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
  });

  it("takes a payout without a destination or with a text amount as an unavailable provider", async () => {
    provider.answer({ status: 200, json: payoutJson({ destination: undefined }) });
    await expect(client().getPayout(PAYOUT)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    provider.answer({ status: 201, json: payoutJson({ amount: "1200" }) });
    await expect(client().createPayout(payout)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
  });

  it("refuses ids, a URL and a destination PostgreSQL could not store, but keeps any whole character", async () => {
    for (const json of [sessionJson({ id: "cs_\u0000" }), sessionJson({ url: "https://pay.example/\ud83d" })]) {
      provider.answer({ status: 200, json });
      await expect(client().getCheckoutSession(SESSION)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    }
    for (const json of [payoutJson({ id: "po_\udc00" }), payoutJson({ destination: "user\u0000" })]) {
      provider.answer({ status: 200, json });
      await expect(client().getPayout(PAYOUT)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    }
    provider.answer({ status: 200, json: sessionJson({ url: "https://pay.example/čšž-🎲" }) });
    expect((await client().getCheckoutSession(SESSION))?.url).toBe("https://pay.example/čšž-🎲");
  });

  it("keeps only the text entries of the metadata", async () => {
    provider.answer({ status: 200, json: sessionJson({ metadata: { tenantId: TENANT_A, count: 3, nested: { a: "b" } } }) });
    expect((await client().getCheckoutSession(SESSION))?.metadata).toEqual({ tenantId: TENANT_A });
    provider.answer({ status: 200, json: payoutJson({ metadata: "none" }) });
    expect((await client().getPayout(PAYOUT))?.metadata).toEqual({});
  });
});
