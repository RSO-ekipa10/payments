import { parseAmount } from "../domain/amount.js";
import { attachCheckoutSession, deferDepositCheck, failDeposit, newDeposit, succeedDeposit } from "../domain/deposit.js";
import type { Deposit, DepositFailureReason } from "../domain/deposit.js";
import { depositFailedEvent, depositSucceededEvent } from "../domain/events.js";
import { isUuid } from "../domain/ids.js";
import { IdempotencyKeyReused, NotFound, PaymentProviderUnavailable, TooManyOpenDeposits, Unavailable, guardDomain } from "./errors.js";
import type { TooManyInADay } from "./errors.js";
import type { Caller, CheckoutSessionStatus, DepositOutcome, PaymentsDeps, ProviderCheckoutSession, TenantRepositories, UseCaseDeps } from "./ports.js";
import { addMs, checkIdempotencyKey, dayUsedUp, eventContext, inCorrelationOf, outboxMessage, providerUnavailable, refusePaused, requestHash } from "./support.js";
import type { TenantCaller } from "./support.js";

const MINUTE_MS = 60_000;

/**
 * When the reconciliation job looks at a waiting deposit next, by the looks so far: after 1, 2, 5 and 10 minutes, then
 * every 20. A lost webhook costs minutes; a deposit nobody pays costs the provider a call now and then, not every minute.
 */
const RECONCILE_STEPS_MS = [1, 2, 5, 10, 20].map((minutes) => minutes * MINUTE_MS);
export const reconcileDelayMs = (looks: number): number => RECONCILE_STEPS_MS[Math.min(looks, RECONCILE_STEPS_MS.length - 1)] ?? 20 * MINUTE_MS;

export interface DepositResult {
  deposit: Deposit;
  /** False when the call repeated an earlier one: same user, same Idempotency-Key, same body. */
  created: boolean;
}

/** The deposit an earlier call with this key made; the same key with another body is refused. */
async function earlierDeposit(repos: TenantRepositories, caller: TenantCaller, key: string, hash: string): Promise<Deposit | null> {
  const earlier = await repos.deposits.findByIdempotencyKey(caller.userId, key);
  if (earlier !== null && earlier.requestHash !== hash) {
    throw new IdempotencyKeyReused();
  }
  return earlier;
}

/** Null while the user and the organization may start one more deposit. */
async function noRoomFor(deps: PaymentsDeps, repos: TenantRepositories, userId: string): Promise<TooManyOpenDeposits | TooManyInADay | null> {
  const pending = await repos.deposits.countOpen(userId);
  if (pending.user >= deps.openDeposits.perUser) return new TooManyOpenDeposits("user");
  if (pending.tenant >= deps.openDeposits.perTenant) return new TooManyOpenDeposits("organization");
  return dayUsedUp(deps, repos.deposits, "deposits", userId);
}

/**
 * Starts a deposit in three parts, and no transaction is open while the provider is asked:
 * 1. the pending deposit is stored and committed;
 * 2. the provider makes a checkout session, with the deposit id as Idempotency-Key, so asking again is harmless;
 * 3. the session goes onto the deposit in a short transaction of its own.
 * When the provider fails, the caller gets 503 with Retry-After and the deposit waits without a session: the same key
 * does parts 2 and 3 again, and so does the reconciliation job, which fails the deposit once it expired without one.
 * Only the provider's verdict ends a deposit, never this call.
 * While the flag "deposits" is off, a call that repeats no earlier one is Paused: nothing is stored or asked for.
 */
export async function createDeposit(deps: PaymentsDeps, caller: TenantCaller, input: { idempotencyKey: unknown; amount: unknown }): Promise<DepositResult> {
  checkIdempotencyKey(input.idempotencyKey);
  const key = input.idempotencyKey;
  const amount = guardDomain(() => parseAmount(input.amount));
  const hash = requestHash({ amount });
  const open = await deps.flags.isOn("deposits", caller);

  const { deposit, created } = await deps.store.tenantTransaction(caller.tenantId, async (repos): Promise<DepositResult> => {
    const earlier = await earlierDeposit(repos, caller, key, hash);
    if (earlier !== null) return { deposit: earlier, created: false };
    if (!open) refusePaused(deps, "deposits");
    const refusal = await noRoomFor(deps, repos, caller.userId);
    if (refusal !== null) {
      // While this request waited to count, the first one with its key may have taken the last place.
      const first = await earlierDeposit(repos, caller, key, hash);
      if (first === null) throw refusal;
      return { deposit: first, created: false };
    }
    const now = deps.clock.now();
    const made = newDeposit({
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
    // The job's first look waits a minute: time enough for this request to finish parts 2 and 3 itself.
    const fresh = guardDomain(() => deferDepositCheck(made, addMs(now, reconcileDelayMs(0)), now));
    if (await repos.deposits.insert(fresh)) {
      repos.afterCommit(() => deps.counters.deposit("started", amount));
      return { deposit: fresh, created: true };
    }
    // A request with the same key committed in between.
    const raced = await earlierDeposit(repos, caller, key, hash);
    if (raced === null) throw new Unavailable("deposit_busy", "Another request with this Idempotency-Key is still running, try again", 1);
    return { deposit: raced, created: false };
  });
  // Ended already, or it has its session (from an earlier call or the job): nothing is left to ask for.
  if (deposit.status !== "pending" || deposit.providerSessionId !== null) return { deposit, created };

  let session: ProviderCheckoutSession;
  try {
    session = await requestCheckoutSession(deps, deposit);
  } catch (error) {
    throw providerUnavailable(error, deps.logger, "creating a checkout session") ?? error;
  }
  return { deposit: await attachSession(deps, deposit, session), created };
}

/** Whether the provider speaks of this deposit: paid is what the session says, credited what the deposit says. */
export const isSessionOf = (deposit: Deposit, session: ProviderCheckoutSession): boolean =>
  (deposit.providerSessionId === null || deposit.providerSessionId === session.id) && deposit.amount === session.amount;

/** An answer about another object is as useless as none, and ends nothing. */
export function sessionOf(deposit: Deposit, session: ProviderCheckoutSession): ProviderCheckoutSession {
  if (isSessionOf(deposit, session)) return session;
  throw new PaymentProviderUnavailable("The payment provider's checkout session does not match the deposit");
}

/** The deposit's checkout session at the provider, made or (for a repeat) found by the deposit id. No transaction is open. */
export async function requestCheckoutSession(deps: PaymentsDeps, deposit: Deposit): Promise<ProviderCheckoutSession> {
  const { successUrl, cancelUrl } = deps.checkout;
  return sessionOf(deposit, await deps.provider.createCheckoutSession({ depositId: deposit.id, tenantId: deposit.tenantId, amount: deposit.amount, successUrl, cancelUrl }));
}

/**
 * Puts the session on the deposit, which is read again under a lock: one that got a session meanwhile (a repeated
 * request, the job) or has ended keeps what it has, and is returned as it is now.
 */
export function attachSession(deps: PaymentsDeps, deposit: Deposit, session: ProviderCheckoutSession): Promise<Deposit> {
  return deps.store.tenantTransaction(deposit.tenantId, async (repos) => {
    const current = await repos.deposits.get(deposit.id, { forUpdate: true });
    if (current === null || current.status !== "pending" || current.providerSessionId !== null) return current ?? deposit;
    const now = deps.clock.now();
    const attached = guardDomain(() => deferDepositCheck(attachCheckoutSession(current, session, now), addMs(now, reconcileDelayMs(current.checkAttempts)), now));
    await repos.deposits.save(attached);
    return attached;
  });
}

/** The caller's own deposit. Another user's or another tenant's is not found, so the caller cannot tell it exists. */
export async function getDeposit(deps: UseCaseDeps, caller: TenantCaller, id: string): Promise<Deposit> {
  const deposit = isUuid(id) ? await deps.store.tenantTransaction(caller.tenantId, (repos) => repos.deposits.get(id.toLowerCase())) : null;
  if (deposit === null || deposit.userId !== caller.userId) throw new NotFound("deposit_not_found", "No such deposit");
  return deposit;
}

export type DepositVerdict = { to: "succeeded" } | { to: "failed"; reason: DepositFailureReason };

/** What the session's state means for its deposit; null while the buyer has not decided. */
export function depositVerdictOf(status: CheckoutSessionStatus): DepositVerdict | null {
  switch (status) {
    case "open":
      return null;
    case "completed":
      return { to: "succeeded" };
    case "declined":
    case "expired":
      return { to: "failed", reason: status };
  }
}

const outcomeOf = (verdict: DepositVerdict): DepositOutcome => (verdict.to === "succeeded" ? "paid" : verdict.reason === "expired" ? "expired" : "failed");

/**
 * Ends a pending deposit and writes its event in the same transaction, so neither exists without the other. `trigger`
 * is what the event was caused by; its correlation id is the deposit's own request's.
 */
export async function settleDeposit(
  repos: TenantRepositories,
  deps: Pick<UseCaseDeps, "ids" | "counters">,
  deposit: Deposit,
  verdict: DepositVerdict,
  trigger: Caller,
  now: Date,
): Promise<Deposit> {
  const context = eventContext(deps, inCorrelationOf(deposit, trigger), now);
  const settled = guardDomain(() => (verdict.to === "succeeded" ? succeedDeposit(deposit, now) : failDeposit(deposit, verdict.reason, now)));
  const event =
    verdict.to === "succeeded"
      ? outboxMessage("DepositSucceeded", depositSucceededEvent(settled, now, context), settled.id, now)
      : outboxMessage("DepositFailed", depositFailedEvent(settled, verdict.reason, now, context), settled.id, now);
  await repos.deposits.save(settled);
  await repos.outbox.add(event);
  repos.afterCommit(() => deps.counters.deposit(outcomeOf(verdict), settled.amount));
  return settled;
}
