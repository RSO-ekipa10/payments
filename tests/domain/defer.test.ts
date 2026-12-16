import { describe, expect, it } from "vitest";
import { failDeposit, deferDepositCheck, newDeposit } from "../../src/domain/deposit.js";
import { deferDebit, deferPayout, markDebited, markPaidOut, newWithdrawal, rejectWithdrawal } from "../../src/domain/withdrawal.js";

// A lease of a job moves the next time and nothing else: not an attempt, not the error.
const NOW = new Date("2026-11-01T10:00:00.000Z");
const UNTIL = new Date("2026-11-01T10:03:00.000Z");
const input = { tenantId: "t-1", userId: "u-1", amount: 700, idempotencyKey: "key", requestHash: "hash", correlationId: "corr-1", now: NOW };

describe("leases of the jobs", () => {
  it("move the next look of a pending deposit only", () => {
    const deposit = newDeposit({ ...input, id: "d-1" });
    expect(deferDepositCheck(deposit, UNTIL, UNTIL)).toEqual({ ...deposit, nextCheckAt: UNTIL, updatedAt: UNTIL });
    expect(() => deferDepositCheck(failDeposit(deposit, "expired", NOW), UNTIL, UNTIL)).toThrow(expect.objectContaining({ code: "illegal_transition" }));
  });

  it("move the next debit of a requested withdrawal only", () => {
    const withdrawal = newWithdrawal({ ...input, id: "w-1" });
    expect(deferDebit(withdrawal, UNTIL, UNTIL)).toEqual({ ...withdrawal, nextDebitAt: UNTIL, updatedAt: UNTIL });
    for (const other of [markDebited(withdrawal, NOW), rejectWithdrawal(withdrawal, "insufficient_credits", NOW)]) {
      expect(() => deferDebit(other, UNTIL, UNTIL)).toThrow(expect.objectContaining({ code: "illegal_transition" }));
    }
  });

  it("move the next payout step of a debited withdrawal only", () => {
    const debited = markDebited(newWithdrawal({ ...input, id: "w-1" }), NOW);
    expect(deferPayout(debited, UNTIL, UNTIL)).toEqual({ ...debited, nextPayoutAt: UNTIL, updatedAt: UNTIL });
    for (const other of [newWithdrawal({ ...input, id: "w-2" }), markPaidOut(debited, NOW)]) {
      expect(() => deferPayout(other, UNTIL, UNTIL)).toThrow(expect.objectContaining({ code: "illegal_transition" }));
    }
  });
});
