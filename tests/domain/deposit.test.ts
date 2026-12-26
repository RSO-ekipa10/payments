import { describe, expect, it } from "vitest";
import {
  DEPOSIT_EXPIRY_MINUTES,
  DEPOSIT_FAILURE_REASONS,
  DEPOSIT_STATUSES,
  attachCheckoutSession,
  canDepositTransition,
  deferDepositCheck,
  failDeposit,
  isDepositExpired,
  newDeposit,
  recordDepositCheck,
  succeedDeposit,
} from "../../src/domain/deposit.js";
import type { Deposit } from "../../src/domain/deposit.js";
import { DomainError } from "../../src/domain/errors.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const LATER = new Date("2026-11-01T10:07:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const input = { id: "d-1", tenantId: "t-1", userId: "u-1", amount: 2500, idempotencyKey: "key-1", requestHash: "hash-1", correlationId: "corr-1", now: NOW };
const session = { id: "cs_1", url: "https://provider.example/checkout/cs_1" };

const pending = (): Deposit => newDeposit(input);
const ended: [string, () => Deposit][] = [
  ["succeeded", () => succeedDeposit(pending(), LATER)],
  ["failed", () => failDeposit(pending(), "declined", LATER)],
];

describe("a new deposit", () => {
  it("is pending, has no session yet, and is first looked at when it expires after 30 minutes", () => {
    expect(DEPOSIT_EXPIRY_MINUTES).toBe(30);
    const { now: _now, ...fields } = input;
    expect(pending()).toEqual({
      ...fields,
      traceparent: null,
      amount: 2500,
      status: "pending",
      providerSessionId: null,
      checkoutUrl: null,
      failureReason: null,
      expiresAt: minutes(30),
      checkAttempts: 0,
      nextCheckAt: minutes(30),
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
      completedAt: null,
    });
  });

  it.each([0, -1, 1.5, "2500"])("refuses the amount %j", (amount) => {
    expect(() => newDeposit({ ...input, amount })).toThrow(expect.objectContaining({ code: "invalid_amount" }));
  });
});

describe("the states of a deposit", () => {
  it("go from pending to succeeded or failed, and nowhere from there", () => {
    const allowed = DEPOSIT_STATUSES.flatMap((from) => DEPOSIT_STATUSES.filter((to) => canDepositTransition(from, to)).map((to) => `${from}->${to}`));
    expect(allowed).toEqual(["pending->succeeded", "pending->failed"]);
  });

  it("end in succeeded with the time, and with nothing left for the jobs", () => {
    const checked = recordDepositCheck(pending(), { at: minutes(31), error: "provider down" }, NOW);
    expect(succeedDeposit(checked, LATER)).toMatchObject({ status: "succeeded", nextCheckAt: null, lastError: null, completedAt: LATER, updatedAt: LATER });
  });

  it.each(DEPOSIT_FAILURE_REASONS)("end in failed for the reason %s", (reason) => {
    expect(failDeposit(pending(), reason, LATER)).toMatchObject({ status: "failed", failureReason: reason, nextCheckAt: null, completedAt: LATER });
  });

  it("leave the deposit they were given as it was", () => {
    const deposit = pending();
    const before = structuredClone(deposit);
    succeedDeposit(deposit, LATER);
    failDeposit(deposit, "expired", LATER);
    attachCheckoutSession(deposit, session, LATER);
    expect(deposit).toEqual(before);
  });

  it.each(ended)("refuse every change of a %s deposit", (_status, make) => {
    const deposit = make();
    for (const change of [
      () => succeedDeposit(deposit, LATER),
      () => failDeposit(deposit, "expired", LATER),
      () => attachCheckoutSession(deposit, session, LATER),
      () => recordDepositCheck(deposit, { at: LATER, error: null }, LATER),
      () => deferDepositCheck(deposit, LATER, LATER),
    ]) {
      expect(change).toThrow(expect.objectContaining({ code: "illegal_transition" }));
    }
  });
});

describe("the checkout session", () => {
  it("is stored on a pending deposit, once", () => {
    const withSession = attachCheckoutSession(pending(), session, LATER);
    expect(withSession).toMatchObject({ status: "pending", providerSessionId: "cs_1", checkoutUrl: session.url, updatedAt: LATER });
    expect(() => attachCheckoutSession(withSession, { id: "cs_2", url: session.url }, LATER)).toThrow(DomainError);
  });
});

describe("the jobs' bookkeeping", () => {
  it("counts a look without a verdict and moves the next one", () => {
    const once = recordDepositCheck(pending(), { at: minutes(32), error: "timeout" }, LATER);
    const twice = recordDepositCheck(once, { at: minutes(36), error: null }, LATER);
    expect(once).toMatchObject({ checkAttempts: 1, nextCheckAt: minutes(32), lastError: "timeout" });
    expect(twice).toMatchObject({ checkAttempts: 2, nextCheckAt: minutes(36), lastError: null });
  });

  it("keeps a last error PostgreSQL can store: at most 500 units, NUL and half pairs replaced", () => {
    const { lastError } = recordDepositCheck(pending(), { at: LATER, error: `bad\u0000answer\ud800${"x".repeat(600)}` }, LATER);
    expect(lastError).toHaveLength(500);
    expect(lastError?.startsWith("bad�answer�")).toBe(true);
  });

  it("moves the next look without counting one (a lease)", () => {
    expect(deferDepositCheck(pending(), minutes(5), LATER)).toEqual({ ...pending(), nextCheckAt: minutes(5), updatedAt: LATER });
  });
});

describe("expiry", () => {
  it("counts for a pending deposit from its 30th minute on", () => {
    expect(isDepositExpired(pending(), minutes(29))).toBe(false);
    expect(isDepositExpired(pending(), minutes(30))).toBe(true);
  });

  it.each(ended)("never counts for a %s deposit", (_status, make) => {
    expect(isDepositExpired(make(), minutes(90))).toBe(false);
  });
});
