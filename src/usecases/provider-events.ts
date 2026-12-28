import { attachCheckoutSession } from "../domain/deposit.js";
import { isUuid } from "../domain/ids.js";
import { attachPayout } from "../domain/withdrawal.js";
import { depositVerdictOf, settleDeposit } from "./deposits.js";
import { guardDomain } from "./errors.js";
import type { Caller, PaymentsDeps, ProviderCheckoutSession, ProviderPayout, TenantRepositories } from "./ports.js";
import { providerUnavailable } from "./support.js";
import { payoutVerdictOf, settleWithdrawal } from "./withdrawals.js";

// The provider's webhook, for deposits and payouts. An event only says which object changed: the object is read back
// from the provider and the state it has now decides, so a repeated, late or reordered event changes nothing. The ids
// in its metadata name the deposit or withdrawal; they count only after the signature check (the web layer's) and the
// read-back, and only when the amount and the owner match. The event id is stored in the transaction of the change.

export interface ProviderEvent {
  /** The same in every delivery of the event. */
  id: string;
  type: string;
  objectKind: "checkout_session" | "payout";
  objectId: string;
  correlationId: string;
}

/** processed: something changed. duplicate: the event came before. ignored: nothing for this event to change. */
export type WebhookOutcome = "processed" | "duplicate" | "ignored";

/** The tenant and the record the metadata names, when both are ids at all. */
function recordOf(metadata: Readonly<Record<string, string>>, key: "depositId" | "withdrawalId"): { tenantId: string; id: string } | null {
  const tenantId = metadata["tenantId"];
  const id = metadata[key];
  return isUuid(tenantId) && isUuid(id) ? { tenantId: tenantId.toLowerCase(), id: id.toLowerCase() } : null;
}

type ReadBack = { kind: "checkout_session"; session: ProviderCheckoutSession } | { kind: "payout"; payout: ProviderPayout };

/** The object as the provider has it now; null when it does not know it. */
async function readBack(deps: PaymentsDeps, event: ProviderEvent): Promise<ReadBack | null> {
  try {
    if (event.objectKind === "checkout_session") {
      const session = await deps.provider.getCheckoutSession(event.objectId);
      return session && { kind: "checkout_session", session };
    }
    const payout = await deps.provider.getPayout(event.objectId);
    return payout && { kind: "payout", payout };
  } catch (error) {
    throw providerUnavailable(error, deps.logger, "reading back the object of a webhook") ?? error;
  }
}

export async function handleProviderEvent(deps: PaymentsDeps, event: ProviderEvent): Promise<WebhookOutcome> {
  // Read back before anything is stored: while the provider cannot answer, nothing is recorded and its retry counts.
  const object = await readBack(deps, event);
  const received = { id: event.id, type: event.type, objectId: event.objectId };
  const record =
    object === null ? null : object.kind === "checkout_session" ? recordOf(object.session.metadata, "depositId") : recordOf(object.payout.metadata, "withdrawalId");
  if (object === null || record === null) {
    deps.logger.warn({ eventId: event.id, objectKind: event.objectKind, objectId: event.objectId }, "A webhook is about an object this service does not know");
    const first = await deps.store.transaction((repos) => repos.providerEvents.markReceived(received, deps.clock.now()));
    return first ? "ignored" : "duplicate";
  }

  // The webhook's own correlation id counts only for a row stored without one; otherwise the request's is kept.
  const trigger: Caller = { userId: "payment-provider", correlationId: event.correlationId, causationId: event.id };
  return deps.store.tenantTransaction(record.tenantId, async (repos): Promise<WebhookOutcome> => {
    const now = deps.clock.now();
    if (!(await repos.providerEvents.markReceived(received, now))) return "duplicate";
    const settle = { repos, deps, recordId: record.id, eventId: event.id, trigger, now };
    return object.kind === "checkout_session" ? onCheckoutSession(settle, object.session) : onPayout(settle, object.payout);
  });
}

interface Settling {
  repos: TenantRepositories;
  deps: PaymentsDeps;
  recordId: string;
  eventId: string;
  trigger: Caller;
  now: Date;
}

async function onCheckoutSession({ repos, deps, recordId, eventId, trigger, now }: Settling, session: ProviderCheckoutSession): Promise<WebhookOutcome> {
  const deposit = await repos.deposits.get(recordId, { forUpdate: true });
  const sessionOfOther = deposit !== null && deposit.providerSessionId !== null && deposit.providerSessionId !== session.id;
  if (deposit === null || sessionOfOther || deposit.amount !== session.amount) {
    deps.logger.error({ needsPerson: true, eventId, depositId: recordId }, "A checkout session does not match the deposit it names");
    return "ignored";
  }
  const verdict = depositVerdictOf(session.status);
  if (verdict === null) return "ignored";
  if (deposit.status !== "pending") {
    if (deposit.status === "failed" && verdict.to === "succeeded") {
      deps.logger.error({ needsPerson: true, eventId, depositId: deposit.id, reason: deposit.failureReason }, "A failed deposit was paid after all: someone has to decide by hand");
    }
    return "ignored";
  }
  // The answer that made the session may have been lost; the provider's own record ties it to this deposit.
  const known = deposit.providerSessionId === null ? guardDomain(() => attachCheckoutSession(deposit, session, now)) : deposit;
  await settleDeposit(repos, deps, known, verdict, trigger, now);
  return "processed";
}

async function onPayout({ repos, deps, recordId, eventId, trigger, now }: Settling, payout: ProviderPayout): Promise<WebhookOutcome> {
  const withdrawal = await repos.withdrawals.get(recordId, { forUpdate: true });
  const payoutOfOther = withdrawal !== null && withdrawal.providerPayoutId !== null && withdrawal.providerPayoutId !== payout.id;
  if (withdrawal === null || payoutOfOther || withdrawal.amount !== payout.amount || withdrawal.userId !== payout.destination) {
    deps.logger.error({ needsPerson: true, eventId, withdrawalId: recordId }, "A payout does not match the withdrawal it names");
    return "ignored";
  }
  const verdict = payoutVerdictOf(payout.status);
  if (verdict === null) return "ignored";
  if (withdrawal.status !== "debited") {
    if ((withdrawal.status === "failed" || withdrawal.status === "refunded") && verdict.to === "paid_out") {
      deps.logger.error({ needsPerson: true, eventId, withdrawalId: withdrawal.id, status: withdrawal.status }, "A payout was paid for a failed withdrawal: the user may be paid twice, someone has to decide by hand");
    }
    return "ignored";
  }
  // The payout job may have made the payout and died before it stored the id.
  const known = withdrawal.providerPayoutId === null ? guardDomain(() => attachPayout(withdrawal, payout.id, now)) : withdrawal;
  await settleWithdrawal(repos, deps, known, verdict, trigger, now);
  return "processed";
}
