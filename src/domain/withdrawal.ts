import { parseAmount } from "./amount.js";
import { DomainError } from "./errors.js";
import { LAST_ERROR_MAX_LENGTH, toStorableText } from "./text.js";

// The withdrawal saga:
//   requested -> debited -> paid_out
//   requested -> rejected
//   debited   -> failed  -> refunded
// - requested: stored; the debit at trading is not known to have happened, so a job repeats it under the same key.
// - debited: trading took the credits; a job sends the payout.
// - failed: the payout did not happen, WithdrawalFailed is out, and trading refunds on its own.
// - refunded: trading's WithdrawalRefunded arrived; the saga is over.
export const WITHDRAWAL_STATUSES = ["requested", "debited", "paid_out", "rejected", "failed", "refunded"] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

/** insufficient_credits: trading answered 409. trading_unavailable: nothing could be sent to trading. */
export const WITHDRAWAL_REJECT_REASONS = ["insufficient_credits", "trading_unavailable"] as const;
export type WithdrawalRejectReason = (typeof WITHDRAWAL_REJECT_REASONS)[number];

/**
 * - forced: the force-payout-failure flag was on, so payments declined the payout itself.
 * - declined: the provider declined it.
 * - payout_lost: the provider no longer knows the payout (404).
 * A payout that cannot be created is never given up: a create that got no answer may have arrived, so the job repeats
 * it under the same Idempotency-Key and only alerts.
 */
export const WITHDRAWAL_FAILURE_REASONS = ["forced", "declined", "payout_lost"] as const;
export type WithdrawalFailureReason = (typeof WITHDRAWAL_FAILURE_REASONS)[number];

export type WithdrawalReason = WithdrawalRejectReason | WithdrawalFailureReason;

const HOUR_MS = 3_600_000;

/**
 * How long a withdrawal counts towards the limits per day. One that could not be sent to trading is a row here and nothing
 * else, and whoever tries again as told makes fifty of them in a few minutes of trading's absence: an hour is enough.
 */
export const countsForMs = ({ reason }: Pick<Withdrawal, "reason">): number => (reason === "trading_unavailable" ? HOUR_MS : 24 * HOUR_MS);

const NEXT: Readonly<Record<WithdrawalStatus, readonly WithdrawalStatus[]>> = {
  requested: ["debited", "rejected"],
  debited: ["paid_out", "failed"],
  paid_out: [],
  rejected: [],
  failed: ["refunded"],
  refunded: [],
};

export const canWithdrawalTransition = (from: WithdrawalStatus, to: WithdrawalStatus): boolean => NEXT[from].includes(to);

/** Nothing more happens to it. A failed withdrawal is not final: it waits for its refund. */
export const isWithdrawalFinal = (status: WithdrawalStatus): boolean => NEXT[status].length === 0;

export interface Withdrawal {
  id: string;
  tenantId: string;
  userId: string;
  /** Credits, i.e. EUR cents. */
  amount: number;
  status: WithdrawalStatus;
  /** The request's Idempotency-Key, unique per user. */
  idempotencyKey: string;
  /** A digest of the request body: the same key with another body is a conflict. */
  requestHash: string;
  /** The correlation id of the request that made it: the debit and the event that ends it carry it too; null on older rows. */
  correlationId: string | null;
  /** The trace of that request, which the jobs go on with; null without one. */
  traceparent: string | null;
  /** Only when rejected, failed or refunded. */
  reason: WithdrawalReason | null;
  /** The provider's payout, once one was created. */
  providerPayoutId: string | null;
  /** Debit attempts without a definite answer, and when the job tries next (while requested). */
  debitAttempts: number;
  nextDebitAt: Date | null;
  /** Payout steps that did not finish, and when the job goes on (while debited). */
  payoutAttempts: number;
  nextPayoutAt: Date | null;
  /**
   * Set by the payout job in the transaction that claims the withdrawal, before it asks the provider for the payout.
   * From then on a payout may exist (an answer can get lost, the process can die before it stores the id), so the
   * force-payout-failure flag no longer applies: only the provider's answer ends it.
   */
  payoutRequestedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** When it became paid_out, rejected or refunded. */
  completedAt: Date | null;
}

export interface NewWithdrawal {
  id: string;
  tenantId: string;
  userId: string;
  amount: unknown;
  idempotencyKey: string;
  requestHash: string;
  correlationId: string;
  traceparent?: string | null;
  now: Date;
}

export function newWithdrawal({ amount, now, traceparent = null, ...fields }: NewWithdrawal): Withdrawal {
  return {
    ...fields,
    traceparent,
    amount: parseAmount(amount),
    status: "requested",
    reason: null,
    providerPayoutId: null,
    debitAttempts: 0,
    // The request itself makes the first debit; the job only picks up what it left open.
    nextDebitAt: now,
    payoutAttempts: 0,
    nextPayoutAt: null,
    payoutRequestedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

function moveTo(withdrawal: Withdrawal, to: WithdrawalStatus): void {
  if (!canWithdrawalTransition(withdrawal.status, to)) {
    throw new DomainError("illegal_transition", `A withdrawal cannot go from ${withdrawal.status} to ${to}`);
  }
}

function only(withdrawal: Withdrawal, status: WithdrawalStatus, what: string): void {
  if (withdrawal.status !== status) throw new DomainError("illegal_transition", `A ${withdrawal.status} withdrawal ${what}`);
}

/** Trading took the credits; the payout job takes over at once. */
export function markDebited(withdrawal: Withdrawal, now: Date): Withdrawal {
  moveTo(withdrawal, "debited");
  return { ...withdrawal, status: "debited", nextDebitAt: null, nextPayoutAt: now, lastError: null, updatedAt: now };
}

/** Nothing was debited, and nothing will be. */
export function rejectWithdrawal(withdrawal: Withdrawal, reason: WithdrawalRejectReason, now: Date): Withdrawal {
  moveTo(withdrawal, "rejected");
  return { ...withdrawal, status: "rejected", reason, nextDebitAt: null, updatedAt: now, completedAt: now };
}

export function markPaidOut(withdrawal: Withdrawal, now: Date): Withdrawal {
  moveTo(withdrawal, "paid_out");
  return { ...withdrawal, status: "paid_out", nextPayoutAt: null, lastError: null, updatedAt: now, completedAt: now };
}

/** The payout did not happen; the refund is trading's answer to the event this leads to. */
export function failWithdrawal(withdrawal: Withdrawal, reason: WithdrawalFailureReason, now: Date): Withdrawal {
  moveTo(withdrawal, "failed");
  return { ...withdrawal, status: "failed", reason, nextPayoutAt: null, updatedAt: now };
}

/** Trading gave the credits back; the saga ends and the failure's reason stays. */
export function markRefunded(withdrawal: Withdrawal, now: Date): Withdrawal {
  moveTo(withdrawal, "refunded");
  return { ...withdrawal, status: "refunded", updatedAt: now, completedAt: now };
}

/** Moves the next debit without counting an attempt: the lease of a job that is working on it. */
export function deferDebit(withdrawal: Withdrawal, until: Date, now: Date): Withdrawal {
  only(withdrawal, "requested", "has no debit to retry");
  return { ...withdrawal, nextDebitAt: until, updatedAt: now };
}

/** Moves the next payout step without counting one: a lease, or the wait for the provider to settle. */
export function deferPayout(withdrawal: Withdrawal, until: Date, now: Date): Withdrawal {
  only(withdrawal, "debited", "has no payout step");
  return { ...withdrawal, nextPayoutAt: until, updatedAt: now };
}

/** The payout job is about to ask for the payout: the first time is remembered, and the row is leased until `until`. */
export function markPayoutRequested(withdrawal: Withdrawal, until: Date, now: Date): Withdrawal {
  only(withdrawal, "debited", "has no payout step");
  return { ...withdrawal, payoutRequestedAt: withdrawal.payoutRequestedAt ?? now, nextPayoutAt: until, updatedAt: now };
}

/** The created payout's id; the withdrawal stays debited until the provider settles it. The same id again is fine. */
export function attachPayout(withdrawal: Withdrawal, payoutId: string, now: Date): Withdrawal {
  only(withdrawal, "debited", "cannot get a payout");
  if (withdrawal.providerPayoutId !== null && withdrawal.providerPayoutId !== payoutId) {
    throw new DomainError("illegal_transition", "The withdrawal already has another payout");
  }
  return { ...withdrawal, providerPayoutId: payoutId, updatedAt: now };
}

/** A debit without a definite answer: counted, with the time of the next try. */
export function recordDebitAttempt(withdrawal: Withdrawal, next: { at: Date; error: string }, now: Date): Withdrawal {
  only(withdrawal, "requested", "has no debit to retry");
  const lastError = toStorableText(next.error, LAST_ERROR_MAX_LENGTH);
  return { ...withdrawal, debitAttempts: withdrawal.debitAttempts + 1, nextDebitAt: next.at, lastError, updatedAt: now };
}

/** A payout step that did not finish: counted, with the time the job goes on. */
export function recordPayoutAttempt(withdrawal: Withdrawal, next: { at: Date; error: string }, now: Date): Withdrawal {
  only(withdrawal, "debited", "has no payout step");
  const lastError = toStorableText(next.error, LAST_ERROR_MAX_LENGTH);
  return { ...withdrawal, payoutAttempts: withdrawal.payoutAttempts + 1, nextPayoutAt: next.at, lastError, updatedAt: now };
}
