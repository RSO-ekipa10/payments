import { describe, expect, it } from "vitest";
import { deferDebit, markDebited } from "../../src/domain/withdrawal.js";
import type { DebitOutcome, DebitRequest, TenantRepositories } from "../../src/usecases/ports.js";
import { IdempotencyKeyReused, InsufficientCredits, NotFound, TenantNotReady, TradingUnavailable, ValidationFailed } from "../../src/usecases/errors.js";
import { retryDebits } from "../../src/usecases/jobs.js";
import { DEBIT_GRACE_MS, getWithdrawal, requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, TENANT_B, tenantCaller } from "../support/harness.js";
import { setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

const request = (idempotencyKey = "w-key", amount: unknown = 300) => ({ idempotencyKey, amount });

/** Runs `during` while trading is being asked, then lets trading answer as it would have. */
function whileDebiting(saga: Saga, during: (debit: DebitRequest) => Promise<void>): void {
  const debit = saga.trading.debit.bind(saga.trading);
  saga.trading.debit = async (input): Promise<DebitOutcome> => {
    await during(input);
    return debit(input);
  };
}

describe("requestWithdrawal", () => {
  it("commits the withdrawal before trading hears of it, and stores the debit trading made", async () => {
    const saga = await setupSaga();
    const now = saga.clock.now();
    let storedFirst: unknown = null;
    whileDebiting(saga, async () => {
      storedFirst = saga.withdrawals()[0];
      await Promise.resolve();
    });

    const { withdrawal, created } = await requestWithdrawal(saga.deps, tenantCaller(), request());

    expect(created).toBe(true);
    // The debit job leaves it alone while this request is still talking to trading.
    expect(storedFirst).toMatchObject({ id: withdrawal.id, status: "requested", nextDebitAt: new Date(now.getTime() + DEBIT_GRACE_MS) });
    expect(withdrawal).toMatchObject({ tenantId: TENANT_A, userId: "user-1", amount: 300, status: "debited", correlationId: "corr-1" });
    expect(saga.withdrawals()).toEqual([withdrawal]);
    expect(saga.trading.requests).toEqual([{ withdrawalId: withdrawal.id, tenantId: TENANT_A, userId: "user-1", amount: 300, correlationId: "corr-1" }]);
    expect(saga.trading.creditsOf(TENANT_A, "user-1")).toBe(1_000_000 - 300);
  });

  it("holds no transaction open while trading is asked", async () => {
    const saga = await setupSaga();
    let storeWasFree: boolean | null = null;
    whileDebiting(saga, async () => {
      const waited = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200));
      storeWasFree = await Promise.race([saga.store.transaction(() => Promise.resolve(true)), waited]);
    });

    await requestWithdrawal(saga.deps, tenantCaller(), request());

    expect(storeWasFree).toBe(true);
  });

  it("rejects it for too few credits, keeps it as rejected, and names it in the error", async () => {
    const saga = await setupSaga();
    saga.trading.setCredits(TENANT_A, "user-1", 299);

    const failure = await requestWithdrawal(saga.deps, tenantCaller(), request()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(InsufficientCredits);
    const [stored] = saga.withdrawals();
    expect(stored).toMatchObject({ status: "rejected", reason: "insufficient_credits" });
    expect(stored?.completedAt).not.toBeNull();
    expect(failure).toMatchObject({ withdrawalId: stored?.id, code: "insufficient_credits" });
  });

  it("rejects it with 503 and Retry-After when nothing could be sent to trading", async () => {
    const saga = await setupSaga();
    saga.trading.answerNext({ kind: "not_sent", reason: "circuit open" });

    const failure = await requestWithdrawal(saga.deps, tenantCaller(), request()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TradingUnavailable);
    expect(failure).toMatchObject({ code: "trading_unavailable", retryAfterSeconds: 10, withdrawalId: saga.withdrawals()[0]?.id });
    expect(saga.withdrawals()[0]).toMatchObject({ status: "rejected", reason: "trading_unavailable" });
  });

  it("lets a user ask for fifty withdrawals in a day, the rejected ones included", async () => {
    const saga = await setupSaga();
    const withdraw = (key: string, userId = "user-1") => requestWithdrawal(saga.deps, tenantCaller(userId), { idempotencyKey: key, amount: 100 });
    saga.trading.answerNext({ kind: "insufficient" });
    await expect(withdraw("rejected")).rejects.toMatchObject({ code: "insufficient_credits" });
    for (let n = 1; n <= 49; n += 1) await withdraw(`w${n}`);

    await expect(withdraw("w50")).rejects.toMatchObject({ kind: "too_many", code: "too_many_withdrawals", retryAfterSeconds: 86_400 });
    expect(saga.withdrawals()).toHaveLength(50);
    expect(saga.trading.requests).toHaveLength(50);
    await expect(withdraw("w49")).resolves.toMatchObject({ created: false });
    await expect(withdraw("w50", "user-2")).resolves.toMatchObject({ created: true });

    saga.clock.advanceMs(86_400_000);
    await expect(withdraw("w50")).resolves.toMatchObject({ created: true });
  });

  it("forgets after an hour what could not be sent to trading, and nothing else", async () => {
    const saga = await setupSaga();
    const deps = { ...saga.deps, perDay: { perUser: 3, perTenant: 500 } };
    const withdraw = (key: string) => requestWithdrawal(deps, tenantCaller(), { idempotencyKey: key, amount: 100 });
    await withdraw("sent");
    for (const key of ["lost-1", "lost-2"]) {
      saga.trading.answerNext({ kind: "not_sent", reason: "circuit open" });
      await expect(withdraw(key)).rejects.toMatchObject({ code: "trading_unavailable" });
    }
    await expect(withdraw("w1")).rejects.toMatchObject({ code: "too_many_withdrawals", retryAfterSeconds: 3600 });

    saga.clock.advanceMs(3_600_000);
    await withdraw("w1");
    await withdraw("w2");
    await expect(withdraw("w3")).rejects.toMatchObject({ code: "too_many_withdrawals", retryAfterSeconds: 23 * 3600 });
  });

  it("answers a repeat with its withdrawal when the first request took the last place while the repeat waited", async () => {
    const saga = await setupSaga();
    const { store } = saga.deps;
    const deps = { ...saga.deps, perDay: { perUser: 1, perTenant: 500 } };
    const first = await requestWithdrawal(deps, tenantCaller(), { idempotencyKey: "twice", amount: 100 });
    // The repeat looked for its key before the first request committed.
    const late: typeof store = Object.assign(Object.create(store) as typeof store, {
      tenantTransaction: <T>(tenantId: string, work: (repos: TenantRepositories) => Promise<T>) =>
        store.tenantTransaction(tenantId, (repos) => {
          let looks = 0;
          const find = (userId: string, key: string) => ((looks += 1) === 1 ? Promise.resolve(null) : repos.withdrawals.findByIdempotencyKey(userId, key));
          return work({ ...repos, withdrawals: { ...repos.withdrawals, findByIdempotencyKey: find } });
        }),
    });

    await expect(requestWithdrawal({ ...deps, store: late }, tenantCaller(), { idempotencyKey: "twice", amount: 100 })).resolves.toMatchObject({ created: false, withdrawal: { id: first.withdrawal.id } });
    await expect(requestWithdrawal({ ...deps, store: late }, tenantCaller(), { idempotencyKey: "another", amount: 100 })).rejects.toMatchObject({ code: "too_many_withdrawals" });
    expect(saga.trading.requests).toHaveLength(1);
  });

  it("limits the withdrawals of a whole organization in a day too", async () => {
    const saga = await setupSaga();
    const deps = { ...saga.deps, perDay: { perUser: 30, perTenant: 2 } };
    const withdraw = (n: number) => requestWithdrawal(deps, tenantCaller(`user-${n}`), { idempotencyKey: "k", amount: 100 });
    await withdraw(1);
    await withdraw(2);
    await expect(withdraw(3)).rejects.toMatchObject({ code: "too_many_withdrawals", message: expect.stringContaining("The organization has") });
  });

  it("keeps it requested without a final answer, with the reason and the time the job tries again", async () => {
    const saga = await setupSaga();
    saga.trading.answerNext({ kind: "unknown", reason: "TimeoutError: the operation timed out" });

    const { withdrawal, created } = await requestWithdrawal(saga.deps, tenantCaller(), request());

    expect(created).toBe(true);
    expect(withdrawal).toMatchObject({ status: "requested", debitAttempts: 1, lastError: "TimeoutError: the operation timed out" });
    expect(withdrawal.nextDebitAt).toEqual(new Date(saga.clock.now().getTime() + 2000));
  });

  it("leaves a debit it could not store to the job, which asks under the same id, and trading takes the credits once", async () => {
    const saga = await setupSaga();
    const transaction = saga.store.tenantTransaction.bind(saga.store);
    whileDebiting(saga, () => {
      const first = saga.trading.requests.length === 0;
      if (first) saga.store.tenantTransaction = () => Promise.reject(new Error("Connection terminated unexpectedly"));
      return Promise.resolve();
    });
    await expect(requestWithdrawal(saga.deps, tenantCaller(), request())).rejects.toThrow("Connection terminated");
    saga.store.tenantTransaction = transaction;

    const repeat = await requestWithdrawal(saga.deps, tenantCaller(), request());
    expect(repeat).toMatchObject({ created: false, withdrawal: { status: "requested" } });
    saga.clock.advanceMs(DEBIT_GRACE_MS);
    await retryDebits(saga.deps, 10);

    expect(saga.withdrawals()).toEqual([expect.objectContaining({ id: repeat.withdrawal.id, status: "debited" })]);
    expect(saga.trading.requests.map((debit) => debit.withdrawalId)).toEqual([repeat.withdrawal.id, repeat.withdrawal.id]);
    expect(saga.trading.creditsOf(TENANT_A, "user-1")).toBe(1_000_000 - 300);
  });

  it("leaves what the debit job stored meanwhile as it is", async () => {
    const saga = await setupSaga();
    whileDebiting(saga, async (debit) => {
      await saga.store.tenantTransaction(TENANT_A, async (repos) => {
        const current = await repos.withdrawals.get(debit.withdrawalId);
        if (current) await repos.withdrawals.save(markDebited(current, saga.clock.now()));
      });
    });
    saga.trading.answerNext({ kind: "not_sent", reason: "circuit open" });

    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), request());

    expect(withdrawal.status).toBe("debited");
  });

  it("does not reject a withdrawal the job has claimed meanwhile: that debit may be on its way", async () => {
    const saga = await setupSaga();
    whileDebiting(saga, async (debit) => {
      saga.clock.advanceMs(DEBIT_GRACE_MS);
      await saga.store.tenantTransaction(TENANT_A, async (repos) => {
        const [due] = await repos.withdrawals.claimDebitDue(saga.clock.now(), 1);
        expect(due?.id).toBe(debit.withdrawalId);
        if (due) await repos.withdrawals.save(deferDebit(due, new Date(saga.clock.now().getTime() + 60_000), saga.clock.now()));
      });
    });
    saga.trading.answerNext({ kind: "not_sent", reason: "circuit open" });

    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), request());

    expect(withdrawal).toMatchObject({ status: "requested", nextDebitAt: new Date(saga.clock.now().getTime() + 60_000) });
  });

  it("answers a repeat with the withdrawal as it is now, still in the first request's correlation, without a second debit", async () => {
    const saga = await setupSaga();
    const first = await requestWithdrawal(saga.deps, tenantCaller(), request());

    const repeat = await requestWithdrawal(saga.deps, tenantCaller("user-1", TENANT_A, 2), request());

    expect(repeat).toEqual({ withdrawal: first.withdrawal, created: false });
    expect(repeat.withdrawal.correlationId).toBe("corr-1");
    expect(saga.trading.requests).toHaveLength(1);
  });

  it("answers a repeat of a rejected request with the same rejection", async () => {
    const saga = await setupSaga();
    saga.trading.setCredits(TENANT_A, "user-1", 0);
    const first = await requestWithdrawal(saga.deps, tenantCaller(), request()).catch((error: unknown) => error);

    const repeat = await requestWithdrawal(saga.deps, tenantCaller(), request()).catch((error: unknown) => error);

    expect(repeat).toBeInstanceOf(InsufficientCredits);
    expect((repeat as InsufficientCredits).withdrawalId).toBe((first as InsufficientCredits).withdrawalId);
    expect(saga.trading.requests).toHaveLength(1);
  });

  it("makes one withdrawal and one debit when the same key comes twice at once", async () => {
    const saga = await setupSaga();

    const results = await Promise.all([1, 2].map(() => requestWithdrawal(saga.deps, tenantCaller(), request("together"))));

    expect(results.map((result) => result.created).sort()).toEqual([false, true]);
    expect(saga.withdrawals()).toHaveLength(1);
    expect(saga.trading.requests).toHaveLength(1);
  });

  it("refuses the key with another body, while another user may use it", async () => {
    const saga = await setupSaga();
    await requestWithdrawal(saga.deps, tenantCaller(), request("mine", 300));

    await expect(requestWithdrawal(saga.deps, tenantCaller(), request("mine", 301))).rejects.toBeInstanceOf(IdempotencyKeyReused);
    expect((await requestWithdrawal(saga.deps, tenantCaller("user-2"), request("mine", 301))).created).toBe(true);
  });

  it.each([0, -300, 0.5, 1_000_001, "300", null])("refuses the amount %s before anything is stored or debited", async (amount) => {
    const saga = await setupSaga();
    await expect(requestWithdrawal(saga.deps, tenantCaller(), request("k", amount))).rejects.toBeInstanceOf(ValidationFailed);
    expect(saga.withdrawals()).toEqual([]);
    expect(saga.trading.requests).toEqual([]);
  });

  it("answers tenant_not_ready for a tenant without its schema, and asks trading nothing", async () => {
    const saga = await setupSaga();
    await expect(requestWithdrawal(saga.deps, tenantCaller("user-1", "018f3c1e-7a00-7000-8000-0000000000cc"), request())).rejects.toBeInstanceOf(TenantNotReady);
    expect(saga.trading.requests).toEqual([]);
  });
});

describe("getWithdrawal", () => {
  it("shows a user their own withdrawal", async () => {
    const saga = await setupSaga();
    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), request());
    expect(await getWithdrawal(saga.deps, tenantCaller(), withdrawal.id)).toEqual(withdrawal);
  });

  it("does not find another user's or tenant's withdrawal, an unknown id or an id that is none", async () => {
    const saga = await setupSaga();
    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), request());

    for (const [who, id] of [
      [tenantCaller("user-2"), withdrawal.id],
      [tenantCaller("user-1", TENANT_B), withdrawal.id],
      [tenantCaller(), "018f3c1e-7a00-7000-8000-000000000404"],
      [tenantCaller(), "nope"],
    ] as const) {
      await expect(getWithdrawal(saga.deps, who, id)).rejects.toBeInstanceOf(NotFound);
    }
  });
});
