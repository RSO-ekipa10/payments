import { describe, expect, it } from "vitest";
import { FakePaymentProvider } from "../../src/adapters/memory/fake-provider.js";
import { PaymentProviderKeyReused, PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { TENANT_A, TENANT_B } from "../support/harness.js";

const DEPOSIT_ID = "018f3c1e-7a00-7000-8000-00000000d001";
const WITHDRAWAL_ID = "018f3c1e-7a00-7000-8000-00000000w001";
const checkout = { depositId: DEPOSIT_ID, tenantId: TENANT_A, amount: 500, successUrl: "http://localhost:5173/ok", cancelUrl: "http://localhost:5173/no" };
const payout = { withdrawalId: WITHDRAWAL_ID, tenantId: TENANT_A, userId: "user-1", amount: 300 };

describe("FakePaymentProvider", () => {
  it("answers a repeated key with the same session as it is now, and another body under it with KeyReused", async () => {
    const provider = new FakePaymentProvider();
    const first = await provider.createCheckoutSession(checkout);
    provider.pay(first.id);

    expect(await provider.createCheckoutSession(checkout)).toEqual({ ...first, status: "completed" });
    await expect(provider.createCheckoutSession({ ...checkout, amount: 501 })).rejects.toBeInstanceOf(PaymentProviderKeyReused);
    expect(provider.sessions()).toHaveLength(1);
  });

  it("lets an open session run out when it is read after its end, and only an open one", async () => {
    let now = new Date("2026-12-01T10:00:00Z");
    const provider = new FakePaymentProvider({ now: () => now, sessionTtlMs: 60_000 });
    const session = await provider.createCheckoutSession(checkout);
    expect(session.expiresAt).toEqual(new Date("2026-12-01T10:01:00Z"));
    const paid = await provider.createCheckoutSession({ ...checkout, depositId: "d-2" });
    provider.pay(paid.id);

    now = new Date("2026-12-01T10:01:00Z");

    expect((await provider.getCheckoutSession(session.id))?.status).toBe("expired");
    expect((await provider.getCheckoutSession(paid.id))?.status).toBe("completed");
    expect(() => provider.decline(session.id)).toThrow("not open");
    expect(() => provider.expire("cs_nothing")).toThrow("No checkout session");
  });

  it("settles pending payouts as paid, or as declined failures while its test mode says so", async () => {
    const provider = new FakePaymentProvider();
    const paid = await provider.createPayout(payout);
    provider.settlePayouts();
    provider.declinePayouts = true;
    const declined = await provider.createPayout({ ...payout, withdrawalId: "w-2", tenantId: TENANT_B });
    provider.settlePayouts();

    expect(await provider.getPayout(paid.id)).toMatchObject({ status: "paid", failureReason: null });
    expect(await provider.getPayout(declined.id)).toMatchObject({ status: "failed", failureReason: "declined", metadata: { tenantId: TENANT_B, withdrawalId: "w-2" } });
    await expect(provider.createPayout({ ...payout, userId: "user-2" })).rejects.toBeInstanceOf(PaymentProviderKeyReused);
  });

  it("forgets sessions, payouts and keys on a restart", async () => {
    const provider = new FakePaymentProvider();
    const session = await provider.createCheckoutSession(checkout);
    const sent = await provider.createPayout(payout);

    provider.restart();

    expect(await provider.getCheckoutSession(session.id)).toBeNull();
    expect(await provider.getPayout(sent.id)).toBeNull();
    expect((await provider.createPayout({ ...payout, amount: 999 })).amount).toBe(999);
  });

  it("fails the next calls on request, and loses answers after doing the work, while recording every call", async () => {
    const provider = new FakePaymentProvider();
    provider.failNext(new PaymentProviderUnavailable("down"));
    await expect(provider.createPayout(payout)).rejects.toThrow("down");
    expect(provider.payouts()).toHaveLength(0);

    provider.loseNextAnswers("createPayout");
    await expect(provider.createPayout(payout)).rejects.toBeInstanceOf(PaymentProviderUnavailable);
    expect(provider.payouts()).toHaveLength(1);

    expect((await provider.createPayout(payout)).id).toBe(provider.payouts()[0]?.id);
    expect(provider.calls).toEqual(["createPayout", "createPayout", "createPayout"]);
  });
});
