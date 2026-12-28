import { parseAmount } from "../domain/amount.js";
import { isUuid } from "../domain/ids.js";
import { withdrawalFailedEvent, withdrawalSucceededEvent } from "../domain/events.js";
import { failWithdrawal, markDebited, markPaidOut, newWithdrawal, recordDebitAttempt, rejectWithdrawal } from "../domain/withdrawal.js";
import type { Withdrawal, WithdrawalFailureReason } from "../domain/withdrawal.js";
import { IdempotencyKeyReused, InsufficientCredits, NotFound, PaymentProviderUnavailable, TradingUnavailable, Unavailable, guardDomain } from "./errors.js";
import type { Caller, DebitOutcome, PaymentsDeps, PayoutStatus, ProviderPayout, TenantRepositories, UseCaseDeps } from "./ports.js";
import { addMs, backoffMs, checkIdempotencyKey, dayUsedUp, eventContext, inCorrelationOf, outboxMessage, refusePaused, requestHash } from "./support.js";
import type { TenantCaller } from "./support.js";

/** The debit job leaves a fresh withdrawal alone this long: the request that stored it is still asking trading. */
export const DEBIT_GRACE_MS = 30_000;
/** Waits between debits without a final answer: 2 s, doubling up to a minute. */
export const DEBIT_RETRY_BASE_MS = 2000;
export const DEBIT_RETRY_MAX_MS = 60_000;

export interface WithdrawalResult {
  withdrawal: Withdrawal;
  /** False when the call repeated an earlier one: same user, same Idempotency-Key, same body. */
  created: boolean;
}

/** The 409 or 503 a rejected withdrawal answers with, the first time and on every repeat. */
export const rejectionOf = (withdrawal: Withdrawal): InsufficientCredits | TradingUnavailable =>
  withdrawal.reason === "trading_unavailable" ? new TradingUnavailable(withdrawal.id) : new InsufficientCredits(withdrawal.id);

async function earlierWithdrawal(repos: TenantRepositories, caller: TenantCaller, key: string, hash: string): Promise<Withdrawal | null> {
  const earlier = await repos.withdrawals.findByIdempotencyKey(caller.userId, key);
  if (earlier !== null && earlier.requestHash !== hash) {
    throw new IdempotencyKeyReused();
  }
  return earlier;
}

/**
 * What trading's answer makes of a requested withdrawal. Without a final answer it stays requested and the job repeats
 * the debit. When nothing was sent it depends on who asked: the request still owes its caller an answer and rejects the
 * withdrawal, for the caller to make another; the job promised nobody anything and only tries later.
 */
function afterDebit(withdrawal: Withdrawal, outcome: DebitOutcome, from: "request" | "job", now: Date): Withdrawal {
  const later = (error: string): Withdrawal =>
    recordDebitAttempt(withdrawal, { at: addMs(now, backoffMs(withdrawal.debitAttempts, DEBIT_RETRY_BASE_MS, DEBIT_RETRY_MAX_MS)), error }, now);
  switch (outcome.kind) {
    case "debited":
      return markDebited(withdrawal, now);
    case "insufficient":
      return rejectWithdrawal(withdrawal, "insufficient_credits", now);
    case "not_sent":
      return from === "request" ? rejectWithdrawal(withdrawal, "trading_unavailable", now) : later(`nothing was sent: ${outcome.reason}`);
    case "unknown":
      return later(outcome.reason);
  }
}

/**
 * Stores trading's answer on the withdrawal, read again under a lock. One that left requested meanwhile (the request
 * and the job can both have asked) keeps what the other stored.
 */
export function storeDebitOutcome(deps: Pick<UseCaseDeps, "store" | "clock" | "counters">, withdrawal: Withdrawal, outcome: DebitOutcome, from: "request" | "job"): Promise<Withdrawal> {
  return deps.store.tenantTransaction(withdrawal.tenantId, async (repos) => {
    const current = await repos.withdrawals.get(withdrawal.id, { forUpdate: true });
    if (current === null) throw new Error(`The withdrawal ${withdrawal.id} is gone`);
    if (current.status !== "requested") return current;
    // The job claimed it while the request was still at it. Its debit may be on the way, so a request that sent nothing
    // must not reject the withdrawal any more: the credits could be gone for good.
    const claimedByJob = current.nextDebitAt?.getTime() !== withdrawal.nextDebitAt?.getTime();
    if (from === "request" && outcome.kind === "not_sent" && claimedByJob) return current;
    const next = guardDomain(() => afterDebit(current, outcome, from, deps.clock.now()));
    await repos.withdrawals.save(next);
    if (next.status === "rejected") repos.afterCommit(() => deps.counters.withdrawal("rejected", next.amount));
    return next;
  });
}

/**
 * Requests a withdrawal, up to trading's debit: it is committed as requested before trading hears of it, then trading
 * debits the credits (idempotent by the withdrawal id), and its answer is stored in a second transaction.
 * Debited, or no final answer: the caller follows the status link. Too few credits, or nothing could be sent to trading:
 * the stored withdrawal is rejected, and InsufficientCredits or TradingUnavailable names it.
 * While the flag "withdrawals" is off, a call that repeats no earlier one is Paused: nothing is stored or debited.
 */
export async function requestWithdrawal(deps: PaymentsDeps, caller: TenantCaller, input: { idempotencyKey: unknown; amount: unknown }): Promise<WithdrawalResult> {
  checkIdempotencyKey(input.idempotencyKey);
  const key = input.idempotencyKey;
  const amount = guardDomain(() => parseAmount(input.amount));
  const hash = requestHash({ amount });
  const open = await deps.flags.isOn("withdrawals", caller);

  const stored = await deps.store.tenantTransaction(caller.tenantId, async (repos): Promise<WithdrawalResult> => {
    const earlier = await earlierWithdrawal(repos, caller, key, hash);
    if (earlier !== null) return { withdrawal: earlier, created: false };
    if (!open) refusePaused(deps, "withdrawals");
    const refusal = await dayUsedUp(deps, repos.withdrawals, "withdrawals", caller.userId);
    if (refusal !== null) {
      // As for a deposit: the first request with this key may have come through while this one waited.
      const first = await earlierWithdrawal(repos, caller, key, hash);
      if (first === null) throw refusal;
      return { withdrawal: first, created: false };
    }
    const now = deps.clock.now();
    const made = newWithdrawal({
      id: deps.ids.newId(),
      tenantId: caller.tenantId,
      userId: caller.userId,
      amount,
      idempotencyKey: key,
      requestHash: hash,
      correlationId: caller.correlationId,
      traceparent: deps.traces.current(),
      now,
    });
    const fresh: Withdrawal = { ...made, nextDebitAt: addMs(now, DEBIT_GRACE_MS) };
    if (await repos.withdrawals.insert(fresh)) {
      repos.afterCommit(() => deps.counters.withdrawal("requested", amount));
      return { withdrawal: fresh, created: true };
    }
    const raced = await earlierWithdrawal(repos, caller, key, hash);
    if (raced === null) throw new Unavailable("withdrawal_busy", "Another request with this Idempotency-Key is still running, try again", 1);
    return { withdrawal: raced, created: false };
  });
  if (!stored.created) {
    // A repeat answers with the withdrawal as it is now, a rejected one with its rejection again.
    if (stored.withdrawal.status === "rejected") throw rejectionOf(stored.withdrawal);
    return stored;
  }

  const { id, tenantId, userId } = stored.withdrawal;
  const outcome = await deps.trading.debit({ withdrawalId: id, tenantId, userId, amount, correlationId: caller.correlationId });
  const withdrawal = await storeDebitOutcome(deps, stored.withdrawal, outcome, "request");
  if (withdrawal.status === "rejected") throw rejectionOf(withdrawal);
  return { withdrawal, created: true };
}

/** The caller's own withdrawal. Another user's or another tenant's is not found, so the caller cannot tell it exists. */
export async function getWithdrawal(deps: UseCaseDeps, caller: TenantCaller, id: string): Promise<Withdrawal> {
  const withdrawal = isUuid(id) ? await deps.store.tenantTransaction(caller.tenantId, (repos) => repos.withdrawals.get(id.toLowerCase())) : null;
  if (withdrawal === null || withdrawal.userId !== caller.userId) throw new NotFound("withdrawal_not_found", "No such withdrawal");
  return withdrawal;
}

/** Whether the provider speaks of this withdrawal's payout: the same id once known, amount and receiver. */
export const isPayoutOf = (withdrawal: Withdrawal, payout: ProviderPayout): boolean =>
  (withdrawal.providerPayoutId === null || withdrawal.providerPayoutId === payout.id) && withdrawal.amount === payout.amount && withdrawal.userId === payout.destination;

/** As `sessionOf`: an answer about another payout ends nothing. */
export function payoutOf(withdrawal: Withdrawal, payout: ProviderPayout): ProviderPayout {
  if (isPayoutOf(withdrawal, payout)) return payout;
  throw new PaymentProviderUnavailable("The payment provider's payout does not match the withdrawal");
}

export type PayoutVerdict = { to: "paid_out" } | { to: "failed"; reason: WithdrawalFailureReason };

/** What the payout's state means for its withdrawal; null while the provider has not settled it. */
export function payoutVerdictOf(status: PayoutStatus): PayoutVerdict | null {
  switch (status) {
    case "pending":
      return null;
    case "paid":
      return { to: "paid_out" };
    case "failed":
      return { to: "failed", reason: "declined" };
  }
}

/**
 * Ends a debited withdrawal and writes its event in the same transaction, caused by `trigger` but correlated
 * with the withdrawal's own request, like trading's debit. A failed one also logs a warning that starts with
 * "WithdrawalFailed": the log alert matches that text, so it fires without trading's help.
 */
export async function settleWithdrawal(
  repos: TenantRepositories,
  deps: Pick<UseCaseDeps, "ids" | "logger" | "counters">,
  withdrawal: Withdrawal,
  verdict: PayoutVerdict,
  trigger: Caller,
  now: Date,
): Promise<Withdrawal> {
  const context = eventContext(deps, inCorrelationOf(withdrawal, trigger), now);
  if (verdict.to === "paid_out") {
    const paid = guardDomain(() => markPaidOut(withdrawal, now));
    await repos.withdrawals.save(paid);
    await repos.outbox.add(outboxMessage("WithdrawalSucceeded", withdrawalSucceededEvent(paid, now, context), paid.id, now));
    repos.afterCommit(() => deps.counters.withdrawal("paid", paid.amount));
    return paid;
  }
  const failed = guardDomain(() => failWithdrawal(withdrawal, verdict.reason, now));
  await repos.withdrawals.save(failed);
  await repos.outbox.add(outboxMessage("WithdrawalFailed", withdrawalFailedEvent(failed, verdict.reason, now, context), failed.id, now));
  deps.logger.warn(
    { withdrawalId: failed.id, tenantId: failed.tenantId, reason: verdict.reason, correlationId: context.correlationId },
    "WithdrawalFailed: the payout failed, trading is asked to refund the credits",
  );
  return failed;
}
