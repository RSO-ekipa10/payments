import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { webhookSignature } from "../../src/domain/webhook-signature.js";
import { createLogger } from "../../src/logger.js";
import { createUseCases } from "../../src/usecases/application.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { buildApp } from "../../src/web/app.js";
import { responseErrors } from "../support/contracts.js";
import { NEVER_BUSY, TENANT_A, WEBHOOK_SECRET, createCore, createHarness, tenantCaller } from "../support/harness.js";

const URL = "/v1/webhooks/payment-provider";
type Harness = Awaited<ReturnType<typeof createHarness>>;
let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.app.close();
});

/** A deposit whose session the buyer paid, and the thin event the provider sends about it. */
async function paidDeposit() {
  const { deposit } = await createDeposit(h.deps, tenantCaller(), { idempotencyKey: "paid", amount: 2500 });
  const sessionId = deposit.providerSessionId ?? "";
  h.provider.pay(sessionId);
  const event = { id: "evt_000000000000000000000001", type: "checkout.session.completed", created: "2026-12-01T10:00:00.000Z", data: { object: "checkout_session", id: sessionId } };
  return { deposit, event };
}

const deposits = () => h.store.snapshot().tenants.get(tenantCaller().tenantId)?.deposits ?? [];

describe("POST /v1/webhooks/payment-provider", () => {
  it("takes a signed event without a user token and answers what it did, in the contract's shape", async () => {
    const { event } = await paidDeposit();

    const response = await h.webhook(event);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "processed" });
    expect(responseErrors(URL, "post", 200, response.body)).toEqual([]);
    expect(deposits()[0]?.status).toBe("succeeded");
    expect((await h.webhook(event)).body).toEqual({ status: "duplicate" });
  });

  it("ends a deposit with an event in the correlation of the request that made it, not in the webhook's", async () => {
    const headers = { ...(await h.bearer({ sub: "user-1", roles: ["trader"], organization: [TENANT_A] })), "idempotency-key": "traced", "x-correlation-id": "trace-deposit-1" };
    const created = await h.app.inject({ method: "POST", url: "/v1/deposits", headers, payload: { amount: 2500 } });
    const sessionId = h.provider.sessions()[0]?.id ?? "";
    h.provider.pay(sessionId);

    const response = await h.webhook({ id: "evt_000000000000000000000002", type: "checkout.session.completed", data: { object: "checkout_session", id: sessionId } });

    expect(response.headers["x-correlation-id"]).not.toBe("trace-deposit-1");
    expect(h.store.snapshot().outbox[0]?.payload).toMatchObject({ correlationid: "trace-deposit-1", data: { depositId: created.json<{ id: string }>().id } });
  });

  it("checks the signature over the bytes as they came, spaces and order included", async () => {
    const { event } = await paidDeposit();
    const spaced = `{ "data" : { "id" : "${event.data.id}", "object" : "checkout_session" },  "type": "${event.type}", "id": "${event.id}" }`;
    expect((await h.webhook(spaced)).body).toEqual({ status: "processed" });
  });

  it.each([
    ["no signature", null],
    ["another secret's signature", `t=1,v1=${webhookSignature("other", "1", "{}").toString("hex")}`],
    ["a malformed header", "v1=abc"],
  ])("refuses an event with %s: 401, and nothing changes", async (_case, signature) => {
    const { event } = await paidDeposit();

    const response = await h.webhook(event, { signature });

    expect(response.status).toBe(401);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.body).toMatchObject({ code: "invalid_signature" });
    expect(responseErrors(URL, "post", 401, response.body)).toEqual([]);
    expect(deposits()[0]?.status).toBe("pending");
    expect(h.store.snapshot().providerEvents).toEqual([]);
  });

  it("refuses a signature older than five minutes, so a recorded call cannot be replayed", async () => {
    const { event } = await paidDeposit();
    const raw = JSON.stringify(event);
    const t = String(Math.floor(h.clock.now().getTime() / 1000) - 301);
    const response = await h.webhook(raw, { signature: `t=${t},v1=${webhookSignature(WEBHOOK_SECRET, t, raw).toString("hex")}` });
    expect(response.status).toBe(401);
  });

  it("checks the signature before it reads the body: unsigned rubbish is a 401, signed rubbish a 400", async () => {
    expect((await h.webhook("{not json", { signature: null })).status).toBe(401);

    for (const body of ["{not json", { id: "evt_1", type: "x", data: { object: "refund", id: "re_1" } }, { id: "", type: "x", data: { object: "payout" } }]) {
      const response = await h.webhook(body);
      expect(response.status).toBe(400);
      expect(responseErrors(URL, "post", 400, response.body)).toEqual([]);
    }
  });

  it("takes a call without any body as zero bytes: a wrong signature is a 401, the right one a 400", async () => {
    const t = String(Math.floor(h.clock.now().getTime() / 1000));
    const post = (v1: string) => h.app.inject({ method: "POST", url: URL, headers: { "provider-signature": `t=${t},v1=${v1}` } });

    const wrong = await post("0".repeat(64));
    const right = await post(webhookSignature(WEBHOOK_SECRET, t, "").toString("hex"));

    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ code: "invalid_signature" });
    expect(right.statusCode).toBe(400);
    expect(right.json()).toMatchObject({ code: "validation_failed", errors: [{ field: "body", message: "is no JSON" }] });
    expect(responseErrors(URL, "post", 400, right.json())).toEqual([]);
  });

  it("answers 503 with Retry-After while the provider cannot be read back, so the provider delivers again", async () => {
    const { event } = await paidDeposit();
    h.provider.failNext(new PaymentProviderUnavailable("down"));

    const response = await h.webhook(event);

    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBe("10");
    expect(responseErrors(URL, "post", 503, response.body)).toEqual([]);
    expect((await h.webhook(event)).body).toEqual({ status: "processed" });
  });

  it("refuses every webhook when no secret is set", async () => {
    const core = createCore();
    const app = buildApp({
      logger: createLogger("silent", new Writable({ write: (_chunk, _encoding, done) => done() })),
      auth: { issuer: "i", audience: "a", getKey: () => Promise.reject(new Error("unused")), rolesClaim: "roles", tenantClaim: "organization" },
      health: { ping: () => Promise.resolve(), isDraining: () => false },
      load: NEVER_BUSY,
      useCases: createUseCases(core.deps),
      webhook: { secret: null, nowSeconds: () => 0 },
    });
    const response = await app.inject({ method: "POST", url: URL, headers: { "content-type": "application/json", "provider-signature": "t=0,v1=00" }, payload: "{}" });
    await app.close();
    expect(response.statusCode).toBe(401);
  });
});
