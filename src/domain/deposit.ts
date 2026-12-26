import { parseAmount } from "./amount.js";
import { DomainError } from "./errors.js";
import { LAST_ERROR_MAX_LENGTH, toStorableText } from "./text.js";

// pending -> succeeded | failed, and both ends are final. Only the provider's webhook (after reading the checkout
// session back) and the background jobs move a deposit.
export const DEPOSIT_STATUSES = ["pending", "succeeded", "failed"] as const;
export type DepositStatus = (typeof DEPOSIT_STATUSES)[number];

/**
 * - declined: the buyer declined at the provider.
 * - expired: the provider says the session ran out, or no longer knows it.
 * - provider_unavailable: the provider could not be reached for the whole expiry time, so no session (and no link) exists.
 */
export const DEPOSIT_FAILURE_REASONS = ["declined", "expired", "provider_unavailable"] as const;
export type DepositFailureReason = (typeof DEPOSIT_FAILURE_REASONS)[number];

/**
 * How long a deposit waits for its checkout session. One that still has none after this fails with
 * provider_unavailable; one that has a session is never ended by this clock, only by the provider's verdict.
 */
export const DEPOSIT_EXPIRY_MINUTES = 30;

const NEXT: Readonly<Record<DepositStatus, readonly DepositStatus[]>> = { pending: ["succeeded", "failed"], succeeded: [], failed: [] };

export const canDepositTransition = (from: DepositStatus, to: DepositStatus): boolean => NEXT[from].includes(to);

export interface Deposit {
  id: string;
  tenantId: string;
  userId: string;
  /** Credits, i.e. EUR cents. */
  amount: number;
  status: DepositStatus;
  /** The request's Idempotency-Key, unique per user. */
  idempotencyKey: string;
  /** A digest of the request body: the same key with another body is a conflict. */
  requestHash: string;
  /** The correlation id of the request that made it, also that of the event that ends it; null on older rows. */
  correlationId: string | null;
  /** The trace of that request, which the reconciliation goes on with; null without one. */
  traceparent: string | null;
  /** The provider's checkout session and where the buyer pays: null until the provider has answered. */
  providerSessionId: string | null;
  checkoutUrl: string | null;
  /** Only when failed. */
  failureReason: DepositFailureReason | null;
  /** From then on a deposit without a session counts as expired. */
  expiresAt: Date;
  /** Looks at the provider that ended without a verdict, and when the reconciliation looks next. */
  checkAttempts: number;
  nextCheckAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** When it became succeeded or failed. */
  completedAt: Date | null;
}

export interface NewDeposit {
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

export function newDeposit({ amount, now, traceparent = null, ...fields }: NewDeposit): Deposit {
  const expiresAt = new Date(now.getTime() + DEPOSIT_EXPIRY_MINUTES * 60_000);
  return {
    ...fields,
    traceparent,
    amount: parseAmount(amount),
    status: "pending",
    providerSessionId: null,
    checkoutUrl: null,
    failureReason: null,
    expiresAt,
    checkAttempts: 0,
    // The first look is at the expiry: a deposit that has its session by then needs none before.
    nextCheckAt: expiresAt,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

function moveTo(deposit: Deposit, to: DepositStatus): void {
  if (!canDepositTransition(deposit.status, to)) throw new DomainError("illegal_transition", `A deposit cannot go from ${deposit.status} to ${to}`);
}

function stillPending(deposit: Deposit, what: string): void {
  if (deposit.status !== "pending") throw new DomainError("illegal_transition", `A ${deposit.status} deposit ${what}`);
}

/** What the provider answered to the checkout request; a pending deposit gets one session, never a second. */
export function attachCheckoutSession(deposit: Deposit, session: { id: string; url: string }, now: Date): Deposit {
  stillPending(deposit, "cannot get a checkout session");
  if (deposit.providerSessionId !== null) throw new DomainError("illegal_transition", "The deposit already has a checkout session");
  return { ...deposit, providerSessionId: session.id, checkoutUrl: session.url, updatedAt: now };
}

export function succeedDeposit(deposit: Deposit, now: Date): Deposit {
  moveTo(deposit, "succeeded");
  return { ...deposit, status: "succeeded", failureReason: null, nextCheckAt: null, lastError: null, updatedAt: now, completedAt: now };
}

export function failDeposit(deposit: Deposit, reason: DepositFailureReason, now: Date): Deposit {
  moveTo(deposit, "failed");
  return { ...deposit, status: "failed", failureReason: reason, nextCheckAt: null, updatedAt: now, completedAt: now };
}

/** A look at the provider without a verdict (no answer, or the session still open): counted, with the next look. */
export function recordDepositCheck(deposit: Deposit, next: { at: Date; error: string | null }, now: Date): Deposit {
  stillPending(deposit, "has nothing to check");
  const lastError = next.error === null ? null : toStorableText(next.error, LAST_ERROR_MAX_LENGTH);
  return { ...deposit, checkAttempts: deposit.checkAttempts + 1, nextCheckAt: next.at, lastError, updatedAt: now };
}

/** Moves the next look without counting one: the lease of a job that is working on it. */
export function deferDepositCheck(deposit: Deposit, until: Date, now: Date): Deposit {
  stillPending(deposit, "has nothing to check");
  return { ...deposit, nextCheckAt: until, updatedAt: now };
}

/** Pending and past its expiry; it matters only for a deposit without a session. */
export const isDepositExpired = (deposit: Deposit, now: Date): boolean => deposit.status === "pending" && now.getTime() >= deposit.expiresAt.getTime();
