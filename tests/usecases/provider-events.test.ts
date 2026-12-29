import { describe, expect, it } from "vitest";
import { attachPayout, failWithdrawal, markPayoutRequested } from "../../src/domain/withdrawal.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { PaymentProviderUnavailable, TenantNotReady } from "../../src/usecases/errors.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, tenantCaller } from "../support/harness.js";
import { eventAbout, setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

let lastKey = 0;

/** A pending deposit with its checkout session at the fake provider. */
async function depositWithSession(saga: Saga, amount = 2500) {
  const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: `d-${++lastKey}`, amount });
  return { deposit, sessionId: deposit.providerSessionId ?? "" };
}

/** A debited withdrawal whose payout the fake provider holds, stored on it unless `storeId` is false. */
async function withdrawalWithPayout(saga: Saga, storeId = true) {
  const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: `w-${++lastKey}`, amount: 400 });
  const payout = await saga.provider.createPayout({ withdrawalId: withdrawal.id, tenantId: TENANT_A, userId: withdrawal.userId, amount: withdrawal.amount });
  await saga.store.tenantTransaction(TENANT_A, async (repos) => {
    const requested = markPayoutRequested(withdrawal, saga.clock.now(), saga.clock.now());
    await repos.withdrawals.save(storeId ? attachPayout(requested, payout.id, saga.clock.now()) : requested);
  });
  return { withdrawal, payoutId: payout.id };
}

const outboxTypes = (saga: Saga) => saga.outbox().map((row) => row.type);

describe("a webhook about a checkout session", () => {
  it("settles a paid deposit as succeeded and writes DepositSucceeded, caused by the event, in the request's correlation", async () => {
    const saga = await setupSaga();
    const { deposit, sessionId } = await depositWithSession(saga);
    saga.provider.pay(sessionId);
    const event = eventAbout("checkout_session", sessionId, "checkout.session.completed");

    expect(await handleProviderEvent(saga.deps, event)).toBe("processed");

    expect(saga.deposits()[0]).toMatchObject({ id: deposit.id, status: "succeeded", completedAt: saga.clock.now() });
    const [row] = saga.outbox();
    expect(row?.type).toBe("si.chance.payments.DepositSucceeded.v1");
    expect(row?.payload).toMatchObject({ correlationid: tenantCaller().correlationId, causationid: event.id, data: { depositId: deposit.id, amount: 2500 } });
    expect(saga.providerEvents()).toEqual([expect.objectContaining({ id: event.id, objectId: sessionId })]);
  });

  it.each([
    ["declined", "decline"],
    ["expired", "expire"],
  ] as const)("fails the deposit as %s and writes DepositFailed", async (reason, act) => {
    const saga = await setupSaga();
    const { sessionId } = await depositWithSession(saga);
    saga.provider[act](sessionId);

    expect(await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId))).toBe("processed");

    expect(saga.deposits()[0]).toMatchObject({ status: "failed", failureReason: reason });
    expect(saga.outbox()[0]?.payload).toMatchObject({ type: "si.chance.payments.DepositFailed.v1", data: { reason } });
  });

  it("goes by the state it reads back, not by the event's type", async () => {
    const saga = await setupSaga();
    const { sessionId } = await depositWithSession(saga);
    saga.provider.decline(sessionId);

    await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId, "checkout.session.completed"));

    expect(saga.deposits()[0]?.status).toBe("failed");
  });

  it("changes nothing for a session that is still open, and nothing for the same event again", async () => {
    const saga = await setupSaga();
    const { sessionId } = await depositWithSession(saga);
    const event = eventAbout("checkout_session", sessionId);

    expect(await handleProviderEvent(saga.deps, event)).toBe("ignored");
    saga.provider.pay(sessionId);
    expect(await handleProviderEvent(saga.deps, event)).toBe("duplicate");

    expect(saga.deposits()[0]?.status).toBe("pending");
    expect(saga.outbox()).toEqual([]);
  });

  it("leaves a deposit that has ended alone, and calls for a person when a failed one was paid after all", async () => {
    const saga = await setupSaga();
    const { sessionId } = await depositWithSession(saga);
    saga.provider.expire(sessionId);
    await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId));

    // The fake cannot pay an expired session; a provider that did is what the error is for.
    const sessions = saga.provider.sessions();
    saga.provider.getCheckoutSession = (id) => Promise.resolve({ ...(sessions.find((session) => session.id === id) ?? sessions[0]!), status: "completed" });
    expect(await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId))).toBe("ignored");

    expect(saga.deposits()[0]?.status).toBe("failed");
    expect(outboxTypes(saga)).toEqual(["si.chance.payments.DepositFailed.v1"]);
    expect(saga.logger.lines).toContainEqual(
      expect.objectContaining({ level: "error", message: expect.stringContaining("paid after all"), fields: expect.objectContaining({ needsPerson: true, depositId: saga.deposits()[0]?.id }) }),
    );
  });

  it("attaches the session to a deposit that never stored it, and settles it", async () => {
    const saga = await setupSaga();
    saga.provider.loseNextAnswers("createCheckoutSession");
    await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "lost", amount: 700 }).catch(() => undefined);
    const [session] = saga.provider.sessions();
    saga.provider.pay(session?.id ?? "");

    expect(await handleProviderEvent(saga.deps, eventAbout("checkout_session", session?.id ?? ""))).toBe("processed");

    expect(saga.deposits()[0]).toMatchObject({ status: "succeeded", providerSessionId: session?.id, checkoutUrl: session?.url });
  });

  it("takes the webhook's correlation id for a deposit stored without one", async () => {
    const saga = await setupSaga();
    const { deposit, sessionId } = await depositWithSession(saga);
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.deposits.save({ ...deposit, correlationId: null }));
    saga.provider.pay(sessionId);

    await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId));

    expect(saga.outbox()[0]?.payload).toMatchObject({ correlationid: "corr-webhook" });
  });

  it("refuses a session whose amount or id differs from the deposit it names", async () => {
    const saga = await setupSaga();
    const { deposit, sessionId } = await depositWithSession(saga, 2500);
    saga.provider.pay(sessionId);
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.deposits.save({ ...deposit, amount: 2600 }));

    expect(await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId))).toBe("ignored");
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.deposits.save({ ...deposit, providerSessionId: "cs_another" }));
    expect(await handleProviderEvent(saga.deps, eventAbout("checkout_session", sessionId))).toBe("ignored");

    expect(saga.deposits()[0]?.status).toBe("pending");
    const line = expect.objectContaining({ needsPerson: true, depositId: deposit.id });
    expect(saga.logger.lines.filter(({ level }) => level === "error").map(({ fields }) => fields)).toEqual([line, line]);
  });

  it("records an event about a session the provider does not know, or one that names nothing of ours, and ignores it", async () => {
    const saga = await setupSaga();
    const unknown = eventAbout("checkout_session", "cs_unknown");
    expect(await handleProviderEvent(saga.deps, unknown)).toBe("ignored");
    expect(await handleProviderEvent(saga.deps, unknown)).toBe("duplicate");

    const foreign = await saga.provider.createCheckoutSession({ depositId: "not-ours", tenantId: TENANT_A, amount: 5, successUrl: "x", cancelUrl: "y" });
    expect(await handleProviderEvent(saga.deps, eventAbout("checkout_session", foreign.id))).toBe("ignored");
    expect(saga.providerEvents()).toHaveLength(2);
  });

  it("answers 503 while the provider cannot be read, and records nothing, so the retry is handled", async () => {
    const saga = await setupSaga();
    const { sessionId } = await depositWithSession(saga);
    saga.provider.pay(sessionId);
    const event = eventAbout("checkout_session", sessionId);
    saga.provider.failNext(new PaymentProviderUnavailable("down"));

    await expect(handleProviderEvent(saga.deps, event)).rejects.toMatchObject({ code: "provider_unavailable", retryAfterSeconds: 10 });
    expect(saga.providerEvents()).toEqual([]);
    expect(await handleProviderEvent(saga.deps, event)).toBe("processed");
  });

  it("answers tenant_not_ready for a tenant that has no schema yet, so the provider tries again", async () => {
    const saga = await setupSaga();
    const session = await saga.provider.createCheckoutSession({
      depositId: "018f3c1e-7a00-7000-8000-00000000d0d0",
      tenantId: "018f3c1e-7a00-7000-8000-0000000000cc",
      amount: 5,
      successUrl: "x",
      cancelUrl: "y",
    });
    await expect(handleProviderEvent(saga.deps, eventAbout("checkout_session", session.id))).rejects.toBeInstanceOf(TenantNotReady);
  });
});

describe("a webhook about a payout", () => {
  it("settles a paid payout as paid_out and writes WithdrawalSucceeded", async () => {
    const saga = await setupSaga();
    const { withdrawal, payoutId } = await withdrawalWithPayout(saga);
    saga.provider.settlePayouts();

    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId, "payout.paid"))).toBe("processed");

    expect(saga.withdrawals()[0]).toMatchObject({ id: withdrawal.id, status: "paid_out" });
    expect(outboxTypes(saga)).toEqual(["si.chance.payments.WithdrawalSucceeded.v1"]);
  });

  it("keeps the request's correlation id through the debit to the event that ends the saga", async () => {
    const saga = await setupSaga();
    const { withdrawal, payoutId } = await withdrawalWithPayout(saga);
    saga.provider.declinePayouts = true;
    saga.provider.settlePayouts();
    const event = eventAbout("payout", payoutId, "payout.failed");

    await handleProviderEvent(saga.deps, event);

    const { correlationId } = tenantCaller();
    expect(withdrawal.correlationId).toBe(correlationId);
    expect(saga.trading.requests).toEqual([expect.objectContaining({ withdrawalId: withdrawal.id, correlationId })]);
    expect(saga.outbox()[0]?.payload).toMatchObject({ type: "si.chance.payments.WithdrawalFailed.v1", correlationid: correlationId, causationid: event.id });
    expect(saga.logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: expect.objectContaining({ correlationId }) }));
  });

  it("fails a declined payout, writes WithdrawalFailed for the refund, and logs the line the alert looks for", async () => {
    const saga = await setupSaga();
    const { withdrawal, payoutId } = await withdrawalWithPayout(saga);
    saga.provider.declinePayouts = true;
    saga.provider.settlePayouts();

    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId, "payout.failed"))).toBe("processed");

    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed", reason: "declined" });
    expect(saga.outbox()[0]?.payload).toMatchObject({ type: "si.chance.payments.WithdrawalFailed.v1", data: { withdrawalId: withdrawal.id, reason: "declined" } });
    expect(saga.logger.lines).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringMatching(/^WithdrawalFailed/) }));
  });

  it("changes nothing while the payout is pending", async () => {
    const saga = await setupSaga();
    const { payoutId } = await withdrawalWithPayout(saga);
    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId))).toBe("ignored");
    expect(saga.withdrawals()[0]?.status).toBe("debited");
  });

  it("takes the payout of a withdrawal that never stored its id, tied to it by the provider's record", async () => {
    const saga = await setupSaga();
    const { payoutId } = await withdrawalWithPayout(saga, false);
    saga.provider.settlePayouts();

    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId))).toBe("processed");

    expect(saga.withdrawals()[0]).toMatchObject({ status: "paid_out", providerPayoutId: payoutId });
  });

  it("refuses a payout to someone else, or of another amount, than the withdrawal it names", async () => {
    const saga = await setupSaga();
    const { withdrawal, payoutId } = await withdrawalWithPayout(saga);
    saga.provider.settlePayouts();
    const stored = saga.withdrawals()[0]!;

    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.withdrawals.save({ ...stored, userId: "user-9" }));
    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId))).toBe("ignored");
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.withdrawals.save({ ...stored, amount: withdrawal.amount + 1 }));
    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId))).toBe("ignored");
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.withdrawals.save({ ...stored, providerPayoutId: "po_another" }));
    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId))).toBe("ignored");

    expect(saga.outbox()).toEqual([]);
    const line = expect.objectContaining({ needsPerson: true, withdrawalId: withdrawal.id });
    expect(saga.logger.lines.filter(({ level }) => level === "error").map(({ fields }) => fields)).toEqual([line, line, line]);
  });

  it("calls for a person when a payout of a failed withdrawal was paid: the user may get the money twice", async () => {
    const saga = await setupSaga();
    const { payoutId } = await withdrawalWithPayout(saga);
    const stored = saga.withdrawals()[0]!;
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.withdrawals.save(failWithdrawal(stored, "forced", saga.clock.now())));
    saga.provider.settlePayouts();

    expect(await handleProviderEvent(saga.deps, eventAbout("payout", payoutId))).toBe("ignored");

    expect(saga.logger.lines).toContainEqual(
      expect.objectContaining({ level: "error", message: expect.stringContaining("paid twice"), fields: expect.objectContaining({ needsPerson: true, withdrawalId: stored.id }) }),
    );
  });
});
