import { deferDepositCheck, isDepositExpired, recordDepositCheck } from "../domain/deposit.js";
import type { Deposit } from "../domain/deposit.js";
import { attachPayout, deferDebit, deferPayout, markPayoutRequested, recordPayoutAttempt } from "../domain/withdrawal.js";
import type { Withdrawal } from "../domain/withdrawal.js";
import { attachSession, depositVerdictOf, reconcileDelayMs, requestCheckoutSession, sessionOf, settleDeposit } from "./deposits.js";
import type { DepositVerdict } from "./deposits.js";
import { PaymentProviderRejected, PaymentProviderUnavailable, guardDomain } from "./errors.js";
import type { Caller, PaymentsDeps, ProviderPayout, TenantRepositories } from "./ports.js";
import { addMs, backoffMs, inCorrelationOf } from "./support.js";
import { payoutOf, payoutVerdictOf, settleWithdrawal, storeDebitOutcome } from "./withdrawals.js";
import type { PayoutVerdict } from "./withdrawals.js";

// The saga's background jobs, plain functions over the ports; src/adapters/jobs/job-runner.ts runs them in a loop.
// Each job claims its due rows in a short transaction (the repositories lock them FOR UPDATE SKIP LOCKED, so two
// replicas never take the same row) and pushes their next time past a lease, commits, then calls the provider or
// trading with no transaction open, and stores the result in a second transaction that reads the row again under a
// lock and leaves it alone when another path (the webhook, the request) got there first. A worker that dies midway
// leaves a row that comes due again when its lease ends, and every call it repeats is idempotent by id.

export const DEPOSIT_LEASE_MS = 120_000;
export const DEBIT_LEASE_MS = 60_000;
export const PAYOUT_LEASE_MS = 120_000;
/** How soon a pending payout is read back again; the webhook is usually quicker. */
export const PAYOUT_POLL_MS = 10_000;
/**
 * From this many payout steps without a result on, each further one logs an error for someone to look. The job never
 * gives a payout up: a create that got no answer may have reached the provider, which would then pay it even after
 * the credits were refunded.
 */
export const PAYOUT_ALERT_ATTEMPTS = 60;
/** The same for a debit, which is repeated once a minute: a role or a secret that is missing at trading never mends by itself. */
export const DEBIT_ALERT_ATTEMPTS = 10;
/** The same for the check of a deposit, about an hour of failures: its user may have paid and waits for the credits. */
export const DEPOSIT_ALERT_ATTEMPTS = 20;
/** A payout and a refund take seconds. After this long one got stuck at the provider or lost on the way to trading. */
export const WAITING_ALERT_MS = 3_600_000;
/** How often such a one is named: once in the window of the alert. */
const WAITING_REPORT_EVERY_MS = 24 * 3_600_000;
/** Waits after a provider failure: 5 s, doubling up to 5 minutes. */
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 300_000;

/** Whether the service is shutting down. A call to a slow provider takes seconds, and the whole shutdown has ten. */
export type Stopped = () => boolean;
const never: Stopped = () => false;

export interface JobCounts {
  deposits: number;
  debits: number;
  payouts: number;
}

const jobCaller = (job: string, id: string): Caller => ({ userId: "system", correlationId: `${job}:${id}`, causationId: job });
const isProviderFailure = (error: unknown): error is Error => error instanceof PaymentProviderUnavailable || error instanceof PaymentProviderRejected;
/** The provider finds fault with the payout itself. Any other refusal, a wrong API key say, tells nothing about an earlier create whose answer got lost. */
const refusesPayout = (error: unknown): boolean => error instanceof PaymentProviderRejected && (error.status === 400 || error.status === 422);
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Claims the due rows of every tenant that has a schema, one transaction per tenant, then works through them one by
 * one, each in the trace of the request that made it. A tenant or a row that fails is logged and skipped: a row keeps its
 * lease and comes due again. Once `stopped` says so, nothing more is claimed or begun: what is left comes due again too.
 * Returns how many rows were claimed.
 */
async function forEachDue<T extends Deposit | Withdrawal>(
  deps: PaymentsDeps,
  job: string,
  claim: (repos: TenantRepositories, now: Date) => Promise<T[]>,
  work: (row: T) => Promise<void>,
  stopped: Stopped,
): Promise<number> {
  let claimed = 0;
  for (const tenantId of await deps.store.repositories.tenants.list()) {
    if (stopped()) break;
    let rows: T[];
    try {
      rows = await deps.store.tenantTransaction(tenantId, (repos) => claim(repos, deps.clock.now()));
    } catch (error) {
      deps.logger.error({ err: error, tenantId, job }, "A background job could not claim a tenant's due rows");
      continue;
    }
    claimed += rows.length;
    for (const row of rows) {
      if (stopped()) break;
      const step = () =>
        work(row).catch((error: unknown) => {
          deps.logger.error({ err: error, tenantId, job }, "A background step failed; it comes due again when its lease ends");
          throw error;
        });
      // Logged above, where the line still names the trace.
      await deps.traces.resume(row, job, step).catch(() => undefined);
    }
  }
  return claimed;
}

// ---- Deposits ----

/**
 * Reads the session of every due pending deposit back, for when its webhook got lost: completed succeeds it,
 * declined or expired fails it, and so does a session the provider forgot (it can never be paid). An open session
 * leaves it pending, whatever payments' clock says: the provider decides when a session ends. A deposit without a
 * session gets one now, or fails with provider_unavailable once its expiry has passed without one.
 */
export function checkDeposits(deps: PaymentsDeps, batchSize: number, stopped = never): Promise<number> {
  return forEachDue(
    deps,
    "deposit check",
    async (repos, now) => {
      const due = await repos.deposits.claimDue(now, batchSize);
      for (const deposit of due) await repos.deposits.save(guardDomain(() => deferDepositCheck(deposit, addMs(now, DEPOSIT_LEASE_MS), now)));
      return due;
    },
    (deposit) => checkDeposit(deps, deposit),
    stopped,
  );
}

/** Runs `work` on the deposit as it is now, if it is still pending. */
function onPendingDeposit(deps: PaymentsDeps, deposit: Deposit, work: (repos: TenantRepositories, current: Deposit, now: Date) => Promise<void>): Promise<void> {
  return deps.store.tenantTransaction(deposit.tenantId, async (repos) => {
    const current = await repos.deposits.get(deposit.id, { forUpdate: true });
    if (current?.status === "pending") await work(repos, current, deps.clock.now());
  });
}

async function checkDeposit(deps: PaymentsDeps, deposit: Deposit): Promise<void> {
  const settle = (verdict: DepositVerdict) =>
    onPendingDeposit(deps, deposit, async (repos, current, now) => {
      await settleDeposit(repos, deps, current, verdict, jobCaller("deposit-check", current.id), now);
    });
  try {
    if (deposit.providerSessionId === null) {
      if (!isDepositExpired(deposit, deps.clock.now())) {
        await attachSession(deps, deposit, await requestCheckoutSession(deps, deposit));
        return;
      }
      await onPendingDeposit(deps, deposit, async (repos, current, now) => {
        // A repeat of the request may have brought a session since the claim, and its user may be paying right now.
        if (current.providerSessionId !== null) return;
        deps.logger.error({ depositId: deposit.id }, "A deposit got no checkout session before it expired: it fails");
        await settleDeposit(repos, deps, current, { to: "failed", reason: "provider_unavailable" }, jobCaller("deposit-check", current.id), now);
      });
      return;
    }
    const session = await deps.provider.getCheckoutSession(deposit.providerSessionId);
    const verdict = session === null ? ({ to: "failed", reason: "expired" } as const) : depositVerdictOf(sessionOf(deposit, session).status);
    if (session === null) {
      deps.logger.error({ needsPerson: true, depositId: deposit.id, sessionId: deposit.providerSessionId }, "The provider no longer knows a checkout session: the deposit counts as expired, although it may have been paid");
    }
    if (verdict !== null) {
      await settle(verdict);
      return;
    }
    // Still open: look again with a growing wait, or just after the session's own end when that comes first.
    await onPendingDeposit(deps, deposit, async (repos, current, now) => {
      const later = addMs(now, reconcileDelayMs(current.checkAttempts + 1)).getTime();
      const end = session?.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
      const at = new Date(end > now.getTime() ? Math.min(later, end + 1000) : later);
      await repos.deposits.save(guardDomain(() => recordDepositCheck(current, { at, error: null }, now)));
    });
  } catch (error) {
    if (!isProviderFailure(error)) throw error;
    deps.logger.warn({ err: error, depositId: deposit.id }, "The payment provider failed a deposit check; it is tried again later");
    await onPendingDeposit(deps, deposit, async (repos, current, now) => {
      if (current.checkAttempts + 1 >= DEPOSIT_ALERT_ATTEMPTS) {
        deps.logger.error({ needsPerson: true, depositId: current.id, attempts: current.checkAttempts + 1 }, "A deposit check keeps failing; the deposit stays pending although it may be paid: this needs a look");
      }
      const at = addMs(now, backoffMs(current.checkAttempts, RETRY_BASE_MS, RETRY_MAX_MS));
      await repos.deposits.save(guardDomain(() => recordDepositCheck(current, { at, error: reasonOf(error) }, now)));
    });
  }
}

// ---- Debits ----

/** Repeats the debit of every due requested withdrawal, with the same withdrawal id, so trading never takes twice. */
export function retryDebits(deps: PaymentsDeps, batchSize: number, stopped = never): Promise<number> {
  return forEachDue(
    deps,
    "debit retry",
    async (repos, now) => {
      const due = await repos.withdrawals.claimDebitDue(now, batchSize);
      for (const withdrawal of due) await repos.withdrawals.save(guardDomain(() => deferDebit(withdrawal, addMs(now, DEBIT_LEASE_MS), now)));
      return due;
    },
    async (withdrawal) => {
      const { id, tenantId, userId, amount } = withdrawal;
      const { correlationId } = inCorrelationOf(withdrawal, jobCaller("debit-retry", id));
      const outcome = await deps.trading.debit({ withdrawalId: id, tenantId, userId, amount, correlationId });
      const after = await storeDebitOutcome(deps, withdrawal, outcome, "job");
      const fields = { withdrawalId: id, outcome: outcome.kind, status: after.status, attempts: after.debitAttempts };
      if (outcome.kind !== "unknown" && outcome.kind !== "not_sent") {
        deps.logger.info(fields, "A debit was repeated");
      } else if (after.debitAttempts >= DEBIT_ALERT_ATTEMPTS) {
        deps.logger.error({ needsPerson: true, ...fields, reason: outcome.reason }, "A debit keeps failing and its withdrawal stays requested: this needs a look");
      } else {
        deps.logger.warn({ ...fields, reason: outcome.reason }, "A debit was repeated without a result");
      }
    },
    stopped,
  );
}

// ---- Payouts ----

/**
 * Takes every due debited withdrawal one payout step further. Without a payout, and before a create was ever sent,
 * the force-payout-failure flag counts: when it is on, the withdrawal fails right in the claim ("forced") and the
 * provider never hears of it. Otherwise the claim records that a create is about to go out (from then on a payout
 * may exist, so the flag no longer applies), and the create follows the commit with the withdrawal id as
 * Idempotency-Key. With a payout, it is read back until the provider settles it; the webhook usually comes first.
 */
export function sendPayouts(deps: PaymentsDeps, batchSize: number, stopped = never): Promise<number> {
  return forEachDue(
    deps,
    "payout",
    async (repos, now) => {
      const leased: Withdrawal[] = [];
      for (const withdrawal of await repos.withdrawals.claimPayoutDue(now, batchSize)) {
        if (withdrawal.providerPayoutId === null && withdrawal.payoutRequestedAt === null && deps.settings.forcePayoutFailure()) {
          await deps.traces.resume(withdrawal, "payout", () => {
            deps.logger.warn({ withdrawalId: withdrawal.id }, "The force-payout-failure flag is on: the payout is declined without asking the provider");
            return settleWithdrawal(repos, deps, withdrawal, { to: "failed", reason: "forced" }, jobCaller("payout", withdrawal.id), now);
          });
          continue;
        }
        const until = addMs(now, PAYOUT_LEASE_MS);
        const lease = guardDomain(() => (withdrawal.providerPayoutId === null ? markPayoutRequested(withdrawal, until, now) : deferPayout(withdrawal, until, now)));
        await repos.withdrawals.save(lease);
        leased.push(lease);
      }
      return leased;
    },
    (withdrawal) => payoutStep(deps, withdrawal),
    stopped,
  );
}

/** Runs `work` on the withdrawal as it is now, if it is still debited (the webhook may have settled it meanwhile). */
function onDebitedWithdrawal(deps: PaymentsDeps, withdrawal: Withdrawal, work: (repos: TenantRepositories, current: Withdrawal, now: Date) => Promise<void>): Promise<void> {
  return deps.store.tenantTransaction(withdrawal.tenantId, async (repos) => {
    const current = await repos.withdrawals.get(withdrawal.id, { forUpdate: true });
    if (current?.status === "debited") await work(repos, current, deps.clock.now());
  });
}

async function payoutStep(deps: PaymentsDeps, withdrawal: Withdrawal): Promise<void> {
  const trigger = jobCaller("payout", withdrawal.id);
  const settle = (repos: TenantRepositories, current: Withdrawal, verdict: PayoutVerdict, now: Date) => settleWithdrawal(repos, deps, current, verdict, trigger, now);
  /** A settled payout ends the withdrawal; a pending one is read again soon. */
  const apply = (payout: ProviderPayout) =>
    onDebitedWithdrawal(deps, withdrawal, async (repos, current, now) => {
      const known = guardDomain(() => attachPayout(current, payout.id, now));
      const verdict = payoutVerdictOf(payout.status);
      if (verdict === null) await repos.withdrawals.save(guardDomain(() => deferPayout(known, addMs(now, PAYOUT_POLL_MS), now)));
      else await settle(repos, known, verdict, now);
    });
  /** Not given up, only tried again later with the same Idempotency-Key; after many tries someone is called. */
  const later = (error: unknown) =>
    onDebitedWithdrawal(deps, withdrawal, async (repos, current, now) => {
      if (current.payoutAttempts + 1 >= PAYOUT_ALERT_ATTEMPTS) {
        deps.logger.error({ needsPerson: true, withdrawalId: current.id, attempts: current.payoutAttempts + 1 }, "A payout step keeps failing; the credits stay debited and the job keeps trying: this needs a look");
      }
      const at = addMs(now, backoffMs(current.payoutAttempts, RETRY_BASE_MS, RETRY_MAX_MS));
      await repos.withdrawals.save(guardDomain(() => recordPayoutAttempt(current, { at, error: reasonOf(error) }, now)));
    });

  if (withdrawal.providerPayoutId === null) {
    let payout: ProviderPayout;
    try {
      payout = payoutOf(withdrawal, await deps.provider.createPayout({ withdrawalId: withdrawal.id, tenantId: withdrawal.tenantId, userId: withdrawal.userId, amount: withdrawal.amount }));
    } catch (error) {
      // No create of this payout can have passed, so the withdrawal can fail.
      if (refusesPayout(error)) {
        deps.logger.error({ err: error, withdrawalId: withdrawal.id }, "The payment provider refused the payout");
        await onDebitedWithdrawal(deps, withdrawal, (repos, current, now) => settle(repos, current, { to: "failed", reason: "declined" }, now).then(() => undefined));
        return;
      }
      if (!isProviderFailure(error)) throw error;
      const level = error instanceof PaymentProviderRejected ? "error" : "warn";
      deps.logger[level]({ err: error, withdrawalId: withdrawal.id }, "The payment provider did not take the payout yet");
      await later(error);
      return;
    }
    await apply(payout);
    return;
  }

  let payout: ProviderPayout | null;
  try {
    const known = await deps.provider.getPayout(withdrawal.providerPayoutId);
    payout = known && payoutOf(withdrawal, known);
  } catch (error) {
    if (!isProviderFailure(error)) throw error;
    deps.logger.warn({ err: error, withdrawalId: withdrawal.id }, "The payment provider gave no answer to a payout check that counts");
    await later(error);
    return;
  }
  if (payout !== null) {
    await apply(payout);
    return;
  }
  deps.logger.error({ needsPerson: true, withdrawalId: withdrawal.id, payoutId: withdrawal.providerPayoutId }, "The provider no longer knows the payout: it is lost and counts as failed");
  await onDebitedWithdrawal(deps, withdrawal, (repos, current, now) => settle(repos, current, { to: "failed", reason: "payout_lost" }, now).then(() => undefined));
}

/**
 * Calls a person for every withdrawal whose credits are taken and that got neither its money nor its refund for an hour.
 * The steps that fail count their attempts; a payout that stays pending and a refund that never comes fail at nothing.
 * Names at most `limit` of each tenant and says when there are more; returns how many it named. A tenant in `lookedAt`
 * is left out for a day after its last look, but not after one that failed.
 */
export async function reportWaitingWithdrawals(deps: Pick<PaymentsDeps, "store" | "clock" | "logger">, limit: number, lookedAt = new Map<string, number>()): Promise<number> {
  const now = deps.clock.now();
  const before = addMs(now, -WAITING_ALERT_MS);
  let waiting = 0;
  for (const tenantId of await deps.store.repositories.tenants.list()) {
    if (now.getTime() - (lookedAt.get(tenantId) ?? Number.NEGATIVE_INFINITY) < WAITING_REPORT_EVERY_MS) continue;
    try {
      const found = await deps.store.tenantTransaction(tenantId, (repos) => repos.withdrawals.listWaiting(before, limit + 1));
      lookedAt.set(tenantId, now.getTime());
      for (const { id, status, createdAt } of found.slice(0, limit)) {
        waiting += 1;
        const what = status === "failed" ? "A failed withdrawal was never refunded: its credits are gone until trading gives them back" : "A payout is not settled: the credits are taken, and the provider has not paid yet";
        deps.logger.error({ needsPerson: true, tenantId, withdrawalId: id, createdAt: createdAt.toISOString() }, what);
      }
      if (found.length > limit) deps.logger.error({ needsPerson: true, tenantId, named: limit }, "More withdrawals of this tenant wait like the ones named");
    } catch (error) {
      deps.logger.warn({ err: error, tenantId }, "The waiting withdrawals of a tenant could not be looked through");
    }
  }
  return waiting;
}

/** One pass of every job; a count at the batch size means more may be waiting. */
export async function runDueWork(deps: PaymentsDeps, batchSize: number, stopped = never): Promise<JobCounts> {
  const deposits = await checkDeposits(deps, batchSize, stopped);
  const debits = await retryDebits(deps, batchSize, stopped);
  const payouts = await sendPayouts(deps, batchSize, stopped);
  return { deposits, debits, payouts };
}
