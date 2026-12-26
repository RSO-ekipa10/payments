import { describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain/errors.js";
import {
  WITHDRAWAL_FAILURE_REASONS,
  WITHDRAWAL_REJECT_REASONS,
  WITHDRAWAL_STATUSES,
  attachPayout,
  canWithdrawalTransition,
  failWithdrawal,
  isWithdrawalFinal,
  markDebited,
  markPaidOut,
  markPayoutRequested,
  markRefunded,
  newWithdrawal,
  recordDebitAttempt,
  recordPayoutAttempt,
  rejectWithdrawal,
} from "../../src/domain/withdrawal.js";
import type { Withdrawal } from "../../src/domain/withdrawal.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const LATER = new Date("2026-11-01T10:02:00.000Z");
const LEASE = new Date("2026-11-01T10:04:00.000Z");
const input = { id: "w-1", tenantId: "t-1", userId: "u-1", amount: 1200, idempotencyKey: "key-1", requestHash: "hash-1", correlationId: "corr-1", now: NOW };

const requested = (): Withdrawal => newWithdrawal(input);
const debited = (): Withdrawal => markDebited(requested(), NOW);
const failed = (): Withdrawal => failWithdrawal(debited(), "declined", LATER);

describe("a new withdrawal", () => {
  it("is requested and due for its debit at once, with nothing else set", () => {
    const { now: _now, ...fields } = input;
    expect(requested()).toEqual({
      ...fields,
      traceparent: null,
      amount: 1200,
      status: "requested",
      reason: null,
      providerPayoutId: null,
      debitAttempts: 0,
      nextDebitAt: NOW,
      payoutAttempts: 0,
      nextPayoutAt: null,
      payoutRequestedAt: null,
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
      completedAt: null,
    });
  });

  it("refuses an amount out of range", () => {
    expect(() => newWithdrawal({ ...input, amount: 1_000_001 })).toThrow(expect.objectContaining({ code: "invalid_amount" }));
  });
});

describe("the saga's states", () => {
  it("allow the five moves of the saga and nothing else", () => {
    const allowed = WITHDRAWAL_STATUSES.flatMap((from) => WITHDRAWAL_STATUSES.filter((to) => canWithdrawalTransition(from, to)).map((to) => `${from}->${to}`));
    expect(allowed).toEqual(["requested->debited", "requested->rejected", "debited->paid_out", "debited->failed", "failed->refunded"]);
  });

  it("end in paid_out, rejected and refunded; failed still waits for its refund", () => {
    expect(WITHDRAWAL_STATUSES.filter(isWithdrawalFinal)).toEqual(["paid_out", "rejected", "refunded"]);
  });

  it("hand the work from the debit job to the payout job once debited", () => {
    const retried = recordDebitAttempt(requested(), { at: LEASE, error: "trading timed out" }, NOW);
    expect(markDebited(retried, LATER)).toMatchObject({ status: "debited", nextDebitAt: null, nextPayoutAt: LATER, lastError: null });
  });

  it.each(WITHDRAWAL_REJECT_REASONS)("end with a rejection for %s", (reason) => {
    expect(rejectWithdrawal(requested(), reason, LATER)).toMatchObject({ status: "rejected", reason, nextDebitAt: null, completedAt: LATER });
  });

  it("end paid out with nothing left for the payout job", () => {
    expect(markPaidOut(debited(), LATER)).toMatchObject({ status: "paid_out", nextPayoutAt: null, completedAt: LATER });
  });

  it.each(WITHDRAWAL_FAILURE_REASONS)("fail for %s without ending, and end refunded with that reason kept", (reason) => {
    const failure = failWithdrawal(debited(), reason, LATER);
    expect(failure).toMatchObject({ status: "failed", reason, nextPayoutAt: null, completedAt: null });
    expect(markRefunded(failure, LEASE)).toMatchObject({ status: "refunded", reason, completedAt: LEASE });
  });

  it("leave the withdrawal they were given as it was", () => {
    const withdrawal = debited();
    const before = structuredClone(withdrawal);
    markPaidOut(withdrawal, LATER);
    attachPayout(withdrawal, "po_1", LATER);
    markPayoutRequested(withdrawal, LEASE, LATER);
    expect(withdrawal).toEqual(before);
  });

  it.each<[string, () => unknown]>([
    ["pay out a requested withdrawal", () => markPaidOut(requested(), LATER)],
    ["fail a requested withdrawal", () => failWithdrawal(requested(), "declined", LATER)],
    ["refund a debited withdrawal", () => markRefunded(debited(), LATER)],
    ["reject a debited withdrawal", () => rejectWithdrawal(debited(), "insufficient_credits", LATER)],
    ["debit a failed withdrawal again", () => markDebited(failed(), LATER)],
    ["refund twice", () => markRefunded(markRefunded(failed(), LATER), LATER)],
    ["pay out a rejected withdrawal", () => markPaidOut(rejectWithdrawal(requested(), "trading_unavailable", LATER), LATER)],
  ])("refuse to %s", (_case, run) => {
    expect(run).toThrow(expect.objectContaining({ code: "illegal_transition" }));
  });
});

describe("the payout", () => {
  it("is attached to a debited withdrawal, which stays debited; the same id again is fine, another is not", () => {
    const attached = attachPayout(debited(), "po_1", LATER);
    expect(attached).toMatchObject({ status: "debited", providerPayoutId: "po_1" });
    expect(attachPayout(attached, "po_1", LEASE).providerPayoutId).toBe("po_1");
    expect(() => attachPayout(attached, "po_2", LEASE)).toThrow(DomainError);
  });

  it("is noted as requested the first time only, and leases the row each time", () => {
    const first = markPayoutRequested(debited(), LEASE, LATER);
    const again = markPayoutRequested(first, new Date(LEASE.getTime() + 60_000), LEASE);
    expect(first).toMatchObject({ payoutRequestedAt: LATER, nextPayoutAt: LEASE });
    expect(again.payoutRequestedAt).toEqual(LATER);
  });

  it.each<[string, () => Withdrawal]>([
    ["requested", requested],
    ["failed", failed],
  ])("is refused on a %s withdrawal", (_status, make) => {
    expect(() => attachPayout(make(), "po_1", LATER)).toThrow(DomainError);
    expect(() => markPayoutRequested(make(), LEASE, LATER)).toThrow(DomainError);
  });
});

describe("the jobs' bookkeeping", () => {
  it("counts a debit without a definite answer, only while requested", () => {
    const once = recordDebitAttempt(requested(), { at: LEASE, error: "timeout" }, LATER);
    expect(once).toMatchObject({ debitAttempts: 1, nextDebitAt: LEASE, lastError: "timeout", updatedAt: LATER });
    expect(() => recordDebitAttempt(debited(), { at: LEASE, error: "x" }, LATER)).toThrow(DomainError);
  });

  it("counts a payout step that did not finish, only while debited", () => {
    const once = recordPayoutAttempt(debited(), { at: LEASE, error: "provider down" }, LATER);
    expect(once).toMatchObject({ payoutAttempts: 1, nextPayoutAt: LEASE, lastError: "provider down" });
    expect(() => recordPayoutAttempt(requested(), { at: LEASE, error: "x" }, LATER)).toThrow(DomainError);
  });

  it("keeps a last error PostgreSQL can store, also when the cut splits a pair", () => {
    const error = `${"x".repeat(499)}🐝 and more`;
    const { lastError } = recordPayoutAttempt(debited(), { at: LEASE, error }, LATER);
    expect(lastError).toBe(`${"x".repeat(499)}�`);
  });
});
