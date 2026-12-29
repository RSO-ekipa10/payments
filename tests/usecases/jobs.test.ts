import { describe, expect, it } from "vitest";
import type { Deposit } from "../../src/domain/deposit.js";
import { markRefunded } from "../../src/domain/withdrawal.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { PaymentProviderKeyReused, PaymentProviderRejected, PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { DEBIT_ALERT_ATTEMPTS, DEPOSIT_ALERT_ATTEMPTS, PAYOUT_ALERT_ATTEMPTS, PAYOUT_POLL_MS, WAITING_ALERT_MS, checkDeposits, reportWaitingWithdrawals, retryDebits, runDueWork, sendPayouts } from "../../src/usecases/jobs.js";
import { DEBIT_GRACE_MS, requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, TENANT_B, tenantCaller } from "../support/harness.js";
import { setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

const MINUTE = 60_000;
const BATCH = 20;
let keys = 0;

async function pendingDeposit(saga: Saga, amount = 1500) {
  const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: `d-${++keys}`, amount });
  return deposit;
}

/** A deposit whose request never reached the provider: pending, without a session. */
async function depositWithoutSession(saga: Saga) {
  saga.provider.failNext(new PaymentProviderUnavailable("down"));
  await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: `d-${++keys}`, amount: 700 })).rejects.toMatchObject({ code: "provider_unavailable" });
  return saga.deposits()[0]!;
}

async function debitedWithdrawal(saga: Saga, amount = 400) {
  const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: `w-${++keys}`, amount });
  return withdrawal;
}

const types = (saga: Saga) => saga.outbox().map((row) => row.type.replace("si.chance.payments.", "").replace(".v1", ""));
const errorLines = (saga: Saga) => saga.logger.lines.filter((line) => line.level === "error");

describe("checkDeposits", () => {
  it("looks only at deposits that are due: the first look is a minute after the deposit was made", async () => {
    const saga = await setupSaga();
    await pendingDeposit(saga);

    expect(await checkDeposits(saga.deps, BATCH)).toBe(0);
    saga.clock.advanceMs(MINUTE);
    expect(await checkDeposits(saga.deps, BATCH)).toBe(1);
  });

  it("settles a deposit whose webhook got lost, as soon as a look finds the session paid, in the request's correlation", async () => {
    const saga = await setupSaga();
    const deposit = await pendingDeposit(saga);
    saga.provider.pay(deposit.providerSessionId!);
    saga.clock.advanceMs(MINUTE);

    await checkDeposits(saga.deps, BATCH);

    expect(saga.deposits()[0]).toMatchObject({ status: "succeeded" });
    expect(saga.outbox()[0]?.payload).toMatchObject({ type: "si.chance.payments.DepositSucceeded.v1", correlationid: tenantCaller().correlationId, causationid: "deposit-check" });
  });

  it("credits nothing for a paid session of another amount, and settles once the provider answers for the deposit", async () => {
    const saga = await setupSaga();
    const deposit = await pendingDeposit(saga, 1500);
    saga.provider.pay(deposit.providerSessionId!);
    const read = saga.provider.getCheckoutSession.bind(saga.provider);
    saga.provider.getCheckoutSession = async (id) => ({ ...(await read(id))!, amount: 15 });
    saga.clock.advanceMs(MINUTE);
    await checkDeposits(saga.deps, BATCH);
    expect(saga.deposits()[0]).toMatchObject({ status: "pending", checkAttempts: 1, lastError: expect.stringContaining("does not match") });
    expect(types(saga)).toEqual([]);

    saga.provider.getCheckoutSession = read;
    saga.clock.advanceMs(MINUTE);
    await checkDeposits(saga.deps, BATCH);
    expect(saga.deposits()[0]).toMatchObject({ status: "succeeded" });
  });

  it("names the job as the correlation of a deposit stored without the request's", async () => {
    const saga = await setupSaga();
    const deposit = await pendingDeposit(saga);
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.deposits.save({ ...deposit, correlationId: null }));
    saga.provider.pay(deposit.providerSessionId!);
    saga.clock.advanceMs(MINUTE);

    await checkDeposits(saga.deps, BATCH);

    expect(saga.outbox()[0]?.payload).toMatchObject({ correlationid: `deposit-check:${deposit.id}` });
  });

  it.each([
    ["declined", "nobody", (saga: Saga, sessionId: string) => saga.provider.decline(sessionId)],
    ["expired", "nobody", (saga: Saga, sessionId: string) => saga.provider.expire(sessionId)],
    ["expired", "a person", (saga: Saga) => saga.provider.restart()],
  ])("fails a deposit as %s and calls %s when its session reads back so, or the provider forgot it", async (reason, called, act) => {
    const saga = await setupSaga();
    const deposit = await pendingDeposit(saga);
    act(saga, deposit.providerSessionId!);
    saga.clock.advanceMs(MINUTE);

    await checkDeposits(saga.deps, BATCH);

    expect(saga.deposits()[0]).toMatchObject({ status: "failed", failureReason: reason });
    expect(types(saga)).toEqual(["DepositFailed"]);
    const line = expect.objectContaining({ needsPerson: true, depositId: deposit.id, sessionId: deposit.providerSessionId });
    expect(errorLines(saga).map(({ fields }) => fields)).toEqual(called === "nobody" ? [] : [line]);
  });

  it("keeps an open session's deposit pending and looks again after 2, 5, 10, then every 20 minutes", async () => {
    const saga = await setupSaga();
    saga.provider.sessionTtlMs = 24 * 60 * MINUTE;
    await pendingDeposit(saga);
    const waits: number[] = [];

    for (const step of [1, 2, 5, 10, 20, 20]) {
      saga.clock.advanceMs(step * MINUTE);
      expect(await checkDeposits(saga.deps, BATCH)).toBe(1);
      const [deposit] = saga.deposits();
      waits.push((deposit!.nextCheckAt!.getTime() - saga.clock.now().getTime()) / MINUTE);
    }

    expect(waits).toEqual([2, 5, 10, 20, 20, 20]);
    expect(saga.deposits()[0]).toMatchObject({ status: "pending", checkAttempts: 6, lastError: null });
  });

  it("looks again just after the session's own end when that comes before the next wait", async () => {
    const saga = await setupSaga();
    saga.provider.sessionTtlMs = 90_000;
    const deposit = await pendingDeposit(saga);
    saga.clock.advanceMs(MINUTE);

    await checkDeposits(saga.deps, BATCH);

    expect(saga.deposits()[0]?.nextCheckAt).toEqual(new Date(deposit.createdAt.getTime() + 90_000 + 1000));
  });

  it("never fails a deposit on its own clock while the provider still says the session is open", async () => {
    const saga = await setupSaga();
    saga.provider.sessionTtlMs = 2 * 60 * MINUTE;
    const deposit = await pendingDeposit(saga);
    saga.clock.advanceMs(45 * MINUTE);

    await checkDeposits(saga.deps, BATCH);
    expect(saga.deposits()[0]?.status).toBe("pending");

    saga.provider.pay(deposit.providerSessionId!);
    saga.clock.advanceMs(20 * MINUTE);
    await checkDeposits(saga.deps, BATCH);
    expect(saga.deposits()[0]?.status).toBe("succeeded");
  });

  it("gives a deposit without a session its session (the same key at the provider), and it waits for the buyer", async () => {
    const saga = await setupSaga();
    const deposit = await depositWithoutSession(saga);
    saga.clock.advanceMs(MINUTE);

    await checkDeposits(saga.deps, BATCH);

    const [session] = saga.provider.sessions();
    expect(saga.deposits()[0]).toMatchObject({ id: deposit.id, status: "pending", providerSessionId: session?.id, checkoutUrl: session?.url });
    expect(session?.metadata).toEqual({ tenantId: TENANT_A, depositId: deposit.id });
  });

  it("fails a deposit that got no session before it expired with provider_unavailable", async () => {
    const saga = await setupSaga();
    await depositWithoutSession(saga);
    saga.clock.advanceMs(30 * MINUTE);

    await checkDeposits(saga.deps, BATCH);

    expect(saga.deposits()[0]).toMatchObject({ status: "failed", failureReason: "provider_unavailable" });
    expect(saga.provider.sessions()).toEqual([]);
    expect(errorLines(saga)).toHaveLength(1);
  });

  it("keeps the deposit pending while the provider fails, counts the look and waits longer each time", async () => {
    const saga = await setupSaga();
    await pendingDeposit(saga);
    saga.clock.advanceMs(MINUTE);
    const waits: number[] = [];

    for (let look = 0; look < 3; look += 1) {
      saga.provider.failNext(new PaymentProviderUnavailable("down"));
      await checkDeposits(saga.deps, BATCH);
      const [deposit] = saga.deposits();
      waits.push(deposit!.nextCheckAt!.getTime() - saga.clock.now().getTime());
      saga.clock.advanceMs(waits.at(-1)!);
    }

    expect(waits).toEqual([5000, 10_000, 20_000]);
    expect(saga.deposits()[0]).toMatchObject({ status: "pending", checkAttempts: 3, lastError: "down" });
  });

  it("looks at a deposit once when two replicas run at the same moment", async () => {
    const saga = await setupSaga();
    await pendingDeposit(saga);
    saga.clock.advanceMs(MINUTE);
    const reads = () => saga.provider.calls.filter((call) => call === "getCheckoutSession").length;

    const claimed = await Promise.all([checkDeposits(saga.deps, BATCH), checkDeposits(saga.deps, BATCH)]);

    expect(claimed.sort()).toEqual([0, 1]);
    expect(reads()).toBe(1);
  });

  it("leaves a deposit the webhook settled while the job was asking", async () => {
    const saga = await setupSaga();
    const deposit = await pendingDeposit(saga);
    saga.provider.decline(deposit.providerSessionId!);
    saga.clock.advanceMs(MINUTE);
    const read = saga.provider.getCheckoutSession.bind(saga.provider);
    saga.provider.getCheckoutSession = async (id) => {
      await saga.store.tenantTransaction(TENANT_A, async (repos) => {
        const current = await repos.deposits.get(deposit.id);
        await repos.deposits.save({ ...current!, status: "succeeded", completedAt: saga.clock.now() });
      });
      return read(id);
    };

    await checkDeposits(saga.deps, BATCH);

    expect(saga.deposits()[0]?.status).toBe("succeeded");
    expect(saga.outbox()).toEqual([]);
  });

  it("logs a step that breaks and goes on with the next deposit", async () => {
    const saga = await setupSaga();
    await pendingDeposit(saga);
    await pendingDeposit(saga);
    saga.provider.failNext(new TypeError("a bug"));
    saga.clock.advanceMs(MINUTE);

    expect(await checkDeposits(saga.deps, BATCH)).toBe(2);

    expect(errorLines(saga)).toEqual([expect.objectContaining({ fields: expect.objectContaining({ job: "deposit check" }) })]);
    expect(saga.deposits().map((deposit) => deposit.checkAttempts).sort()).toEqual([0, 1]);
  });
});

describe("a deposit that gets its link while the job works through the ones before it", () => {
  it("is not failed: its user pays and gets the credits", async () => {
    const saga = await setupSaga();
    const first = await depositWithoutSession(saga);
    const late = { idempotencyKey: `d-${++keys}`, amount: 900 };
    saga.provider.failNext(new PaymentProviderUnavailable("down"));
    await expect(createDeposit(saga.deps, tenantCaller(), late)).rejects.toMatchObject({ code: "provider_unavailable" });
    saga.clock.advanceMs(31 * MINUTE);
    // Both are claimed at once. Before it is the second one's turn, its user asks again and gets the link.
    const { traces } = saga.deps;
    const deps = {
      ...saga.deps,
      traces: {
        current: () => traces.current(),
        resume: async <T>(row: { tenantId: string; traceparent: string | null }, name: string, work: () => Promise<T>): Promise<T> => {
          if ((row as Deposit).id !== first.id) await createDeposit(saga.deps, tenantCaller(), late);
          return traces.resume(row, name, work);
        },
      },
    };

    await checkDeposits(deps, BATCH);

    const second = saga.deposits().find((deposit) => deposit.id !== first.id)!;
    expect(saga.deposits().find((deposit) => deposit.id === first.id)).toMatchObject({ status: "failed", failureReason: "provider_unavailable" });
    expect(second).toMatchObject({ status: "pending" });
    saga.provider.pay(second.providerSessionId!);
    saga.clock.advanceMs(5 * MINUTE);
    await checkDeposits(saga.deps, BATCH);
    expect(saga.deposits().find((deposit) => deposit.id === second.id)).toMatchObject({ status: "succeeded" });
  });
});

describe("a debit that never gets a result", () => {
  it("says why at each try, and calls for a look after many", async () => {
    const saga = await setupSaga();
    const debit = () => Promise.resolve({ kind: "unknown", reason: "trading answered PERMISSION_DENIED" } as const);
    const deps = { ...saga.deps, trading: { debit } };
    await requestWithdrawal(deps, tenantCaller(), { idempotencyKey: "never", amount: 400 });
    const tries = DEBIT_ALERT_ATTEMPTS + 2;
    for (let attempt = 0; attempt < tries; attempt += 1) {
      saga.clock.advanceMs(saga.withdrawals()[0]!.nextDebitAt!.getTime() - saga.clock.now().getTime());
      expect(await retryDebits(deps, BATCH)).toBe(1);
    }

    expect(saga.withdrawals()[0]).toMatchObject({ status: "requested" });
    const lines = saga.logger.lines.filter((line) => line.level === "warn" || line.level === "error");
    expect(lines).toHaveLength(tries);
    expect(JSON.stringify(lines[0])).toContain("PERMISSION_DENIED");
    expect(errorLines(saga).length).toBeGreaterThanOrEqual(2);
    for (const { fields } of errorLines(saga)) expect(fields).toMatchObject({ needsPerson: true, withdrawalId: saga.withdrawals()[0]?.id });
    expect(lines.at(-1)?.level).toBe("error");
    expect(lines[0]?.level).toBe("warn");
  });
});

describe("a deposit check that keeps failing", () => {
  it("leaves the deposit pending, and calls for a look after many tries: it may be paid", async () => {
    const saga = await setupSaga();
    const deposit = await pendingDeposit(saga);
    saga.provider.pay(deposit.providerSessionId!);
    const tries = DEPOSIT_ALERT_ATTEMPTS + 1;
    for (let attempt = 0; attempt < tries; attempt += 1) {
      saga.provider.failNext(new PaymentProviderRejected(401, "unauthorized", "refused"));
      saga.clock.advanceMs(saga.deposits()[0]!.nextCheckAt!.getTime() - saga.clock.now().getTime());
      expect(await checkDeposits(saga.deps, BATCH)).toBe(1);
    }

    expect(saga.deposits()[0]).toMatchObject({ status: "pending", checkAttempts: tries });
    expect(errorLines(saga).map((line) => line.fields)).toEqual([
      expect.objectContaining({ needsPerson: true, depositId: deposit.id, attempts: DEPOSIT_ALERT_ATTEMPTS }),
      expect.objectContaining({ needsPerson: true, depositId: deposit.id, attempts: tries }),
    ]);

    saga.clock.advanceMs(5 * MINUTE);
    await checkDeposits(saga.deps, BATCH);
    expect(saga.deposits()[0]).toMatchObject({ status: "succeeded" });
  });
});

describe("a shutdown in the middle of a pass", () => {
  it("claims nothing in the tenants that are left, so another instance can take their rows at once", async () => {
    const saga = await setupSaga();
    for (const tenant of [TENANT_A, TENANT_B]) await createDeposit(saga.deps, tenantCaller("user-1", tenant), { idempotencyKey: "k", amount: 100 });
    saga.clock.advanceMs(MINUTE);
    let stopped = false;
    const get = saga.provider.getCheckoutSession.bind(saga.provider);
    saga.provider.getCheckoutSession = (id) => {
      stopped = true;
      return get(id);
    };

    expect(await checkDeposits(saga.deps, BATCH, () => stopped)).toBe(1);
    stopped = false;
    expect(await checkDeposits(saga.deps, BATCH)).toBe(1);
  });

  it("ends after the row in hand, in every tenant and every job", async () => {
    const saga = await setupSaga();
    for (let i = 0; i < 3; i += 1) await debitedWithdrawal(saga);
    await requestWithdrawal(saga.deps, tenantCaller("user-1", TENANT_B), { idempotencyKey: "b", amount: 400 });
    let stopped = false;
    const create = saga.provider.createPayout.bind(saga.provider);
    let calls = 0;
    saga.provider.createPayout = (input) => {
      calls += 1;
      stopped = true;
      return create(input);
    };

    await runDueWork(saga.deps, BATCH, () => stopped);
    expect(calls).toBe(1);

    // The others were claimed and come due again when their lease ends.
    stopped = false;
    saga.provider.createPayout = create;
    saga.clock.advanceMs(10 * MINUTE);
    await runDueWork(saga.deps, BATCH);
    expect(saga.provider.payouts()).toHaveLength(4);
  });
});

describe("retryDebits", () => {
  it("repeats a debit whose answer got lost with the same withdrawal id, and trading takes the credits once", async () => {
    const saga = await setupSaga();
    saga.trading.loseNextAnswers();
    const withdrawal = await debitedWithdrawal(saga);
    expect(withdrawal.status).toBe("requested");
    saga.clock.advanceMs(2000);

    expect(await retryDebits(saga.deps, BATCH)).toBe(1);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", lastError: null });
    expect(saga.trading.requests.map((request) => request.withdrawalId)).toEqual([withdrawal.id, withdrawal.id]);
    expect(saga.trading.requests.map((request) => request.correlationId)).toEqual([tenantCaller().correlationId, tenantCaller().correlationId]);
    expect(saga.trading.creditsOf(TENANT_A, "user-1")).toBe(1_000_000 - 400);
  });

  it("rejects the withdrawal when trading's final answer is too few credits", async () => {
    const saga = await setupSaga();
    saga.trading.answerNext({ kind: "unknown", reason: "timeout" }, { kind: "insufficient" });
    await debitedWithdrawal(saga);
    saga.clock.advanceMs(2000);

    await retryDebits(saga.deps, BATCH);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "rejected", reason: "insufficient_credits" });
  });

  it("never rejects a debit that could not be sent, and waits longer each time trading stays out of reach", async () => {
    const saga = await setupSaga();
    saga.trading.answerNext({ kind: "unknown", reason: "timeout" }, { kind: "not_sent", reason: "circuit open" }, { kind: "unknown", reason: "503" });
    await debitedWithdrawal(saga);
    const waits: number[] = [];
    const errors: unknown[] = [];
    for (let pass = 0; pass < 2; pass += 1) {
      saga.clock.advanceMs(saga.withdrawals()[0]!.nextDebitAt!.getTime() - saga.clock.now().getTime());
      await retryDebits(saga.deps, BATCH);
      waits.push(saga.withdrawals()[0]!.nextDebitAt!.getTime() - saga.clock.now().getTime());
      errors.push(saga.withdrawals()[0]!.lastError);
    }

    expect(waits).toEqual([4000, 8000]);
    expect(errors).toEqual(["nothing was sent: circuit open", "503"]);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "requested", debitAttempts: 3 });
  });

  it("leaves a fresh withdrawal to its request for the grace time, and takes a due one once with two replicas", async () => {
    const saga = await setupSaga();
    const debit = saga.trading.debit.bind(saga.trading);
    let requestStillAsking = true;
    // The request's own debit hangs; the job must not step in before the grace time is over.
    saga.trading.debit = (input) => (requestStillAsking ? new Promise(() => undefined) : debit(input));
    void requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: "slow", amount: 100 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    saga.clock.advanceMs(DEBIT_GRACE_MS - 1);
    expect(await retryDebits(saga.deps, BATCH)).toBe(0);

    requestStillAsking = false;
    saga.clock.advanceMs(1);
    expect((await Promise.all([retryDebits(saga.deps, BATCH), retryDebits(saga.deps, BATCH)])).sort()).toEqual([0, 1]);
    expect(saga.withdrawals()[0]?.status).toBe("debited");
  });
});

describe("sendPayouts", () => {
  it("creates a debited withdrawal's payout once, reads it back while pending, and pays it out once the provider settled it", async () => {
    const saga = await setupSaga();
    const withdrawal = await debitedWithdrawal(saga);

    await sendPayouts(saga.deps, BATCH);
    const [payout] = saga.provider.payouts();
    expect(payout).toMatchObject({ amount: 400, destination: "user-1", metadata: { tenantId: TENANT_A, withdrawalId: withdrawal.id } });
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", providerPayoutId: payout?.id, payoutRequestedAt: saga.clock.now() });

    saga.clock.advanceMs(PAYOUT_POLL_MS);
    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]?.status).toBe("debited");

    saga.provider.settlePayouts();
    saga.clock.advanceMs(PAYOUT_POLL_MS);
    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals()[0]?.status).toBe("paid_out");
    expect(saga.provider.calls.filter((call) => call === "createPayout")).toHaveLength(1);
    expect(types(saga)).toEqual(["WithdrawalSucceeded"]);
  });

  it("fails the withdrawal when the provider's test mode declines the payout, with WithdrawalFailed for the refund", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    saga.provider.declinePayouts = true;
    await sendPayouts(saga.deps, BATCH);
    saga.provider.settlePayouts();
    saga.clock.advanceMs(PAYOUT_POLL_MS);

    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed", reason: "declined" });
    expect(types(saga)).toEqual(["WithdrawalFailed"]);
  });

  it("declines the payout itself while the force-payout-failure flag is on, and never asks the provider", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    saga.settings.payoutsFail = true;

    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed", reason: "forced" });
    expect(saga.provider.calls).toEqual([]);
    expect(types(saga)).toEqual(["WithdrawalFailed"]);
    expect(saga.outbox()[0]?.payload).toMatchObject({ correlationid: tenantCaller().correlationId, causationid: "payout" });
  });

  it("reads the flag at each use, and no longer applies it once a create may have gone out", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    saga.provider.loseNextAnswers("createPayout");
    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", providerPayoutId: null, payoutAttempts: 1 });

    saga.settings.payoutsFail = true;
    saga.clock.advanceMs(5000);
    await sendPayouts(saga.deps, BATCH);

    // The lost create made a payout: it is found by its key and attached, not declined.
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", providerPayoutId: saga.provider.payouts()[0]?.id });
    expect(saga.provider.payouts()).toHaveLength(1);
  });

  it("waits longer each time the provider does not take the payout, and sends it with the same key when it does", async () => {
    const saga = await setupSaga();
    const { id } = await debitedWithdrawal(saga);
    const keysSent: string[] = [];
    const createPayout = saga.provider.createPayout.bind(saga.provider);
    saga.provider.createPayout = (input) => (keysSent.push(input.withdrawalId), createPayout(input));
    saga.provider.failNext(...Array.from({ length: 8 }, () => new PaymentProviderUnavailable("down")));
    const waits: number[] = [];
    for (let pass = 0; pass < 8; pass += 1) {
      await sendPayouts(saga.deps, BATCH);
      waits.push(saga.withdrawals()[0]!.nextPayoutAt!.getTime() - saga.clock.now().getTime());
      saga.clock.advanceMs(waits.at(-1)!);
    }
    expect(waits.map((ms) => ms / 1000)).toEqual([5, 10, 20, 40, 80, 160, 300, 300]);

    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", providerPayoutId: saga.provider.payouts()[0]?.id });
    expect(keysSent).toEqual(Array.from({ length: 9 }, () => id));
  });

  it("ends nothing by an answer about another payout, whether it was made or read back, and goes on asking", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    const { createPayout, getPayout } = { createPayout: saga.provider.createPayout.bind(saga.provider), getPayout: saga.provider.getPayout.bind(saga.provider) };
    saga.provider.createPayout = async (input) => ({ ...(await createPayout(input)), destination: "somebody-else" });
    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", providerPayoutId: null, payoutAttempts: 1, lastError: expect.stringContaining("does not match") });

    saga.provider.createPayout = createPayout;
    saga.clock.advanceMs(5000);
    await sendPayouts(saga.deps, BATCH);
    saga.provider.settlePayouts();
    saga.provider.getPayout = async (id) => ({ ...(await getPayout(id))!, amount: 1 });
    saga.clock.advanceMs(PAYOUT_POLL_MS);
    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", lastError: expect.stringContaining("does not match") });
    expect(types(saga)).toEqual([]);

    saga.provider.getPayout = getPayout;
    saga.clock.advanceMs(MINUTE);
    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "paid_out" });
  });

  it("treats a payout the provider forgot as lost: failed, payout_lost", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    await sendPayouts(saga.deps, BATCH);
    saga.provider.restart();
    saga.clock.advanceMs(PAYOUT_POLL_MS);

    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed", reason: "payout_lost" });
    expect(errorLines(saga).map(({ fields }) => fields)).toEqual([expect.objectContaining({ needsPerson: true, withdrawalId: saga.withdrawals()[0]?.id })]);
  });

  it.each([401, 403, 404, 409, 415])("does not refund a payout that was paid but whose answer got lost, when the repeat is refused with %s", async (status) => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    saga.provider.loseNextAnswers("createPayout");
    await sendPayouts(saga.deps, BATCH);
    saga.provider.settlePayouts();

    saga.provider.failNext(new PaymentProviderRejected(status, null, "refused"));
    saga.clock.advanceMs(10 * MINUTE);
    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited" });
    expect(types(saga)).toEqual([]);
    expect(errorLines(saga)).toHaveLength(1);

    saga.clock.advanceMs(10 * MINUTE);
    await sendPayouts(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "paid_out" });
    expect(types(saga)).toEqual(["WithdrawalSucceeded"]);
  });

  it("fails the withdrawal when the provider refuses the payout, but keeps trying on a reused key, which may mean a payout exists", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    await debitedWithdrawal(saga);
    saga.provider.failNext(new PaymentProviderRejected(400, "validation_failed", "refused"), new PaymentProviderKeyReused("reused"));

    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals().map((withdrawal) => [withdrawal.status, withdrawal.reason]).sort()).toEqual([
      ["debited", null],
      ["failed", "declined"],
    ]);
  });

  it("never gives a payout up while the provider does not answer, and calls for a look after many tries", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    for (let attempt = 0; attempt < PAYOUT_ALERT_ATTEMPTS + 5; attempt += 1) {
      saga.provider.loseNextAnswers("createPayout");
      await sendPayouts(saga.deps, BATCH);
      saga.clock.advanceMs(saga.withdrawals()[0]!.nextPayoutAt!.getTime() - saga.clock.now().getTime());
    }

    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", payoutAttempts: PAYOUT_ALERT_ATTEMPTS + 5 });
    expect(saga.provider.payouts()).toHaveLength(1);
    expect(types(saga)).toEqual([]);
    expect(errorLines(saga)).toHaveLength(6);
    for (const { fields } of errorLines(saga)) expect(fields).toMatchObject({ needsPerson: true, withdrawalId: saga.withdrawals()[0]?.id });
  });

  it("keeps reading a payout that exists while the provider is down, and only waits", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    await sendPayouts(saga.deps, BATCH);
    saga.clock.advanceMs(PAYOUT_POLL_MS);
    saga.provider.failNext(new PaymentProviderUnavailable("down"));

    await sendPayouts(saga.deps, BATCH);

    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", payoutAttempts: 1, lastError: "down" });
  });

  it("takes a due payout once when two replicas run at the same moment", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);

    expect((await Promise.all([sendPayouts(saga.deps, BATCH), sendPayouts(saga.deps, BATCH)])).sort()).toEqual([0, 1]);
    expect(saga.provider.calls).toEqual(["createPayout"]);
  });
});

describe("reportWaitingWithdrawals", () => {
  it("calls a person for a failed withdrawal that nobody refunded within an hour, and for no paid one", async () => {
    const saga = await setupSaga();
    const { id } = await debitedWithdrawal(saga);
    saga.settings.payoutsFail = true;
    await sendPayouts(saga.deps, BATCH);
    saga.settings.payoutsFail = false;
    await debitedWithdrawal(saga);
    await sendPayouts(saga.deps, BATCH);
    saga.provider.settlePayouts();
    saga.clock.advanceMs(PAYOUT_POLL_MS);
    await sendPayouts(saga.deps, BATCH);
    saga.clock.advanceMs(WAITING_ALERT_MS - PAYOUT_POLL_MS);
    expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(0);

    saga.clock.advanceMs(1);
    expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(1);
    expect(errorLines(saga).map((line) => line.fields)).toEqual([expect.objectContaining({ needsPerson: true, tenantId: TENANT_A, withdrawalId: id })]);

    await saga.store.tenantTransaction(TENANT_A, async (repos) => repos.withdrawals.save(markRefunded((await repos.withdrawals.get(id))!, saga.clock.now())));
    expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(0);
  });

  it("calls one for a payout that the provider keeps pending, however often it was looked at", async () => {
    const saga = await setupSaga();
    const { id } = await debitedWithdrawal(saga);
    for (let looks = 0; looks < 3; looks += 1) {
      await sendPayouts(saga.deps, BATCH);
      expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(0);
      saga.clock.advanceMs(WAITING_ALERT_MS / 3);
    }
    saga.clock.advanceMs(1);
    await sendPayouts(saga.deps, BATCH);
    expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(1);
    expect(errorLines(saga)).toEqual([expect.objectContaining({ message: expect.stringContaining("not settled"), fields: expect.objectContaining({ needsPerson: true, withdrawalId: id }) })]);
  });

  it("counts the hour of a payout from when it was asked for, not from the request", async () => {
    const saga = await setupSaga();
    saga.trading.answerNext({ kind: "unknown", reason: "timeout" });
    await debitedWithdrawal(saga);
    saga.clock.advanceMs(2 * WAITING_ALERT_MS);
    await runDueWork(saga.deps, BATCH);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited" });

    expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(0);
    saga.clock.advanceMs(WAITING_ALERT_MS + 1);
    expect(await reportWaitingWithdrawals(saga.deps, BATCH)).toBe(1);
  });

  it("names as many as it may and says that there are more", async () => {
    const saga = await setupSaga();
    saga.settings.payoutsFail = true;
    for (let n = 0; n < 3; n += 1) await debitedWithdrawal(saga, 10);
    await sendPayouts(saga.deps, BATCH);
    saga.clock.advanceMs(WAITING_ALERT_MS + 1);

    expect(await reportWaitingWithdrawals(saga.deps, 2)).toBe(2);
    expect(errorLines(saga)).toHaveLength(3);
    expect(errorLines(saga).at(-1)).toMatchObject({ message: expect.stringContaining("More withdrawals"), fields: { needsPerson: true, tenantId: TENANT_A, named: 2 } });
    expect(await reportWaitingWithdrawals(saga.deps, 3)).toBe(3);
    expect(errorLines(saga)).toHaveLength(6);
  });

  it("goes on with the other tenants when one cannot be read, and leaves only those out that it has read today", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    saga.settings.payoutsFail = true;
    await sendPayouts(saga.deps, BATCH);
    saga.clock.advanceMs(WAITING_ALERT_MS + 1);
    const list = saga.store.repositories.tenants.list.bind(saga.store.repositories.tenants);
    const missing = "018f3c1e-7a00-7000-8000-0000000000cc";
    saga.store.repositories.tenants.list = async () => [missing, ...(await list())];
    const lookedAt = new Map<string, number>();

    expect(await reportWaitingWithdrawals(saga.deps, BATCH, lookedAt)).toBe(1);
    expect(lookedAt.has(TENANT_A)).toBe(true);
    expect(lookedAt.has(missing)).toBe(false);
    saga.clock.advanceMs(24 * 60 * MINUTE - 1);
    expect(await reportWaitingWithdrawals(saga.deps, BATCH, lookedAt)).toBe(0);
    saga.clock.advanceMs(1);
    expect(await reportWaitingWithdrawals(saga.deps, BATCH, lookedAt)).toBe(1);
  });
});

describe("runDueWork", () => {
  it("runs the three jobs over every tenant and says how much each claimed", async () => {
    const saga = await setupSaga();
    await pendingDeposit(saga);
    await debitedWithdrawal(saga);
    await requestWithdrawal(saga.deps, tenantCaller("user-1", TENANT_B), { idempotencyKey: "b", amount: 50 });
    saga.clock.advanceMs(MINUTE);

    expect(await runDueWork(saga.deps, BATCH)).toEqual({ deposits: 1, debits: 0, payouts: 2 });
  });

  it("logs a tenant whose rows cannot be claimed and serves the others", async () => {
    const saga = await setupSaga();
    await debitedWithdrawal(saga);
    const list = saga.store.repositories.tenants.list.bind(saga.store.repositories.tenants);
    saga.store.repositories.tenants.list = async () => ["018f3c1e-7a00-7000-8000-0000000000cc", ...(await list())];

    expect((await runDueWork(saga.deps, BATCH)).payouts).toBe(1);
    expect(errorLines(saga).length).toBeGreaterThan(0);
  });
});
