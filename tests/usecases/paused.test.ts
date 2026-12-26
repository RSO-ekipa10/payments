import { describe, expect, it } from "vitest";
import { withdrawalRefundedHandler } from "../../src/usecases/consumers.js";
import { createDeposit, getDeposit } from "../../src/usecases/deposits.js";
import { IdempotencyKeyReused, InsufficientCredits, PaymentProviderUnavailable, Paused, ValidationFailed } from "../../src/usecases/errors.js";
import { runDueWork } from "../../src/usecases/jobs.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { getWithdrawal, requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, TENANT_B, tenantCaller } from "../support/harness.js";
import { eventAbout, refunded, setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

const HOUR = 3_600_000;

/** Both use cases that begin something, and what they leave behind. */
const KINDS = [
  { flag: "deposits", other: "withdrawals", start: createDeposit, rows: (saga: Saga, tenantId?: string) => saga.deposits(tenantId), calls: (saga: Saga) => saga.provider.sessions() },
  { flag: "withdrawals", other: "deposits", start: requestWithdrawal, rows: (saga: Saga, tenantId?: string) => saga.withdrawals(tenantId), calls: (saga: Saga) => saga.trading.requests },
] as const;

describe.each(KINDS)("while $flag are paused", ({ flag, other, start, rows, calls }) => {
  const input = { idempotencyKey: "k", amount: 500 };

  it("refuses a new one before anything is stored or anybody is called, and counts it", async () => {
    const saga = await setupSaga();
    saga.flags.turn(flag, "off");

    const refused = await start(saga.deps, tenantCaller(), input).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(Paused);
    expect(refused).toMatchObject({ kind: "unavailable", code: `${flag}_paused`, retryAfterSeconds: 300 });
    expect(rows(saga)).toEqual([]);
    expect(calls(saga)).toEqual([]);
    expect(saga.counters.counted).toEqual([`${flag} refused`]);
  });

  it("takes the refused one with the same key once the flag is on again", async () => {
    const saga = await setupSaga();
    saga.flags.turn(flag, "off");
    await expect(start(saga.deps, tenantCaller(), input)).rejects.toThrow(Paused);

    saga.flags.turn(flag, "on");

    await expect(start(saga.deps, tenantCaller(), input)).resolves.toMatchObject({ created: true });
    expect(rows(saga)).toHaveLength(1);
  });

  it("still answers a repeat with what its first call made, and the key with another body with a conflict", async () => {
    const saga = await setupSaga();
    const first = await start(saga.deps, tenantCaller(), input);
    saga.flags.turn(flag, "off");

    await expect(start(saga.deps, tenantCaller(), input)).resolves.toEqual({ ...first, created: false });
    await expect(start(saga.deps, tenantCaller(), { ...input, amount: 501 })).rejects.toThrow(IdempotencyKeyReused);
    expect(saga.counters.counted).not.toContain(`${flag} refused`);
  });

  it("goes on for other organizations when only one is paused", async () => {
    const saga = await setupSaga();
    saga.flags.turn(flag, "off", TENANT_A);

    await expect(start(saga.deps, tenantCaller("user-1", TENANT_A), input)).rejects.toThrow(Paused);
    await expect(start(saga.deps, tenantCaller("user-1", TENANT_B), input)).resolves.toMatchObject({ created: true });
    expect(rows(saga, TENANT_A)).toEqual([]);
    expect(rows(saga, TENANT_B)).toHaveLength(1);
  });

  it(`has nothing to do with ${other}`, async () => {
    const saga = await setupSaga();
    saga.flags.turn(other, "off");
    await expect(start(saga.deps, tenantCaller(), input)).resolves.toMatchObject({ created: true });
  });

  it("names a wrong request as before", async () => {
    const saga = await setupSaga();
    saga.flags.turn(flag, "off");
    await expect(start(saga.deps, tenantCaller(), { ...input, amount: 0 })).rejects.toThrow(ValidationFailed);
    await expect(start(saga.deps, tenantCaller(), { ...input, idempotencyKey: undefined })).rejects.toThrow(ValidationFailed);
    expect(saga.counters.counted).toEqual([]);
  });
});

describe("what had begun before both were paused", () => {
  async function paused(prepare: (saga: Saga) => Promise<unknown>) {
    const saga = await setupSaga();
    await prepare(saga);
    saga.flags.turn("deposits", "off");
    saga.flags.turn("withdrawals", "off");
    return saga;
  }

  it("a deposit is paid by its webhook and can be read", async () => {
    const saga = await paused(({ deps }) => createDeposit(deps, tenantCaller(), { idempotencyKey: "d", amount: 500 }));
    const session = saga.provider.sessions()[0]?.id ?? "";
    saga.provider.pay(session);

    await expect(handleProviderEvent(saga.deps, eventAbout("checkout_session", session))).resolves.toBe("processed");
    await expect(getDeposit(saga.deps, tenantCaller(), saga.deposits()[0]?.id ?? "")).resolves.toMatchObject({ status: "succeeded" });
  });

  it("a deposit without its payment page gets one, from a repeat or from the job", async () => {
    const saga = await paused(async ({ deps, provider }) => {
      for (const idempotencyKey of ["repeat", "job"]) {
        provider.failNext(new PaymentProviderUnavailable("down"));
        await expect(createDeposit(deps, tenantCaller(), { idempotencyKey, amount: 500 })).rejects.toMatchObject({ code: "provider_unavailable" });
      }
    });

    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "repeat", amount: 500 })).resolves.toMatchObject({ created: false, deposit: { status: "pending" } });
    expect(saga.deposits().filter(({ checkoutUrl }) => checkoutUrl !== null)).toHaveLength(1);
    saga.clock.advanceMs(2 * 60_000);
    await runDueWork(saga.deps, 10);
    expect(saga.deposits().filter(({ checkoutUrl }) => checkoutUrl !== null)).toHaveLength(2);
  });

  it("a withdrawal without an answer is debited by the job, paid out and settled", async () => {
    const saga = await paused(({ deps, trading }) => {
      trading.answerNext({ kind: "unknown", reason: "lost" });
      return requestWithdrawal(deps, tenantCaller(), { idempotencyKey: "w", amount: 500 });
    });
    saga.clock.advanceMs(HOUR);

    await runDueWork(saga.deps, 10);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited" });
    saga.provider.settlePayouts();
    await expect(handleProviderEvent(saga.deps, eventAbout("payout", saga.provider.payouts()[0]?.id ?? ""))).resolves.toBe("processed");
    await expect(getWithdrawal(saga.deps, tenantCaller(), saga.withdrawals()[0]?.id ?? "")).resolves.toMatchObject({ status: "paid_out" });
  });

  it("a withdrawal whose payout failed is refunded", async () => {
    const saga = await paused(({ deps }) => requestWithdrawal(deps, tenantCaller(), { idempotencyKey: "w", amount: 400 }));
    saga.settings.payoutsFail = true;
    await runDueWork(saga.deps, 10);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed" });

    await withdrawalRefundedHandler(saga.deps)(refunded(saga.withdrawals()[0]?.id ?? ""));
    expect(saga.withdrawals()[0]).toMatchObject({ status: "refunded" });
  });

  it("a rejected withdrawal is rejected again when it is repeated, not paused", async () => {
    const saga = await paused(async ({ deps, trading }) => {
      trading.setCredits(TENANT_A, "user-1", 10);
      await expect(requestWithdrawal(deps, tenantCaller(), { idempotencyKey: "w", amount: 500 })).rejects.toThrow(InsufficientCredits);
    });
    await expect(requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: "w", amount: 500 })).rejects.toThrow(InsufficientCredits);
    expect(saga.counters.counted).not.toContain("withdrawals refused");
  });
});
