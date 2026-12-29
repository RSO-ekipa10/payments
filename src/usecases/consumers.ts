import { parseTenantCreated, parseWithdrawalRefunded } from "../domain/consumed-events.js";
import type { ReceivedEvent } from "../domain/consumed-events.js";
import { CONSUMED_EVENTS } from "../domain/events.js";
import { markRefunded } from "../domain/withdrawal.js";
import { UnprocessableEvent, guardDomain } from "./errors.js";
import type { ConsumedEventHandler, Repositories, TenantRepositories, UseCaseDeps } from "./ports.js";

// The handlers of the events payments consumes (ADR-053). Each records the event id in the transaction of the change the
// event causes, so a redelivery changes nothing. A handler throws to get the event again (the database is down) and
// throws UnprocessableEvent for an event that can never be handled.

/** The inbox's consumer names, also the durable consumers' names on the broker. */
export const TENANT_CREATED_CONSUMER = "payments-tenant-created";
export const WITHDRAWAL_REFUNDED_CONSUMER = "payments-withdrawal-refunded";

interface Consumption<T, R extends Repositories> {
  consumer: string;
  type: string;
  /** The event's data as the contract allows it; null for anything else. */
  parse: (event: ReceivedEvent) => T | null;
  /** What an event that does not parse lacks. */
  invalid: string;
  /** The transaction the change and its inbox record share. */
  transaction: (event: ReceivedEvent, work: (repos: R) => Promise<void>) => Promise<void>;
  /** The change; it runs only for an event the inbox has not seen. */
  apply: (repos: R, data: T, event: ReceivedEvent, now: Date) => Promise<void>;
}

function inboxHandler<T, R extends Repositories>(deps: UseCaseDeps, consumption: Consumption<T, R>): ConsumedEventHandler {
  const { consumer, type, parse, invalid, transaction, apply } = consumption;
  return async (event) => {
    if (event.type !== type) throw new UnprocessableEvent(`Unexpected event type ${event.type}`);
    const data = parse(event);
    if (data === null) throw new UnprocessableEvent(invalid);
    await transaction(event, async (repos) => {
      const now = deps.clock.now();
      if (await repos.inbox.markProcessed(consumer, { id: event.id, type: event.type }, now)) await apply(repos, data, event, now);
    });
  };
}

/** TenantCreated: the tenant's schema is made, migrated and registered. */
export const tenantCreatedHandler = (deps: UseCaseDeps): ConsumedEventHandler =>
  inboxHandler(deps, {
    consumer: TENANT_CREATED_CONSUMER,
    type: CONSUMED_EVENTS.tenantCreated.type,
    parse: parseTenantCreated,
    invalid: "TenantCreated without a valid tenant id",
    transaction: (_event, work: (repos: Repositories) => Promise<void>) => deps.store.transaction(work),
    apply: async (repos, { tenantId }, event, now) => {
      await repos.tenants.provision(tenantId, now);
      deps.logger.info({ tenantId, eventId: event.id }, "A tenant schema is ready");
    },
  });

/**
 * WithdrawalRefunded: trading gave a failed withdrawal's credits back, and the saga ends. An event that fits no failed
 * withdrawal (unknown, another user or amount, another state) is dropped, since waiting cannot make it fit, and a person is
 * called: the two services disagree about credits. Only for a withdrawal that is refunded already it says nothing new. A
 * tenant without its schema yet gets the event again (TenantNotReady).
 */
export const withdrawalRefundedHandler = (deps: UseCaseDeps): ConsumedEventHandler =>
  inboxHandler(deps, {
    consumer: WITHDRAWAL_REFUNDED_CONSUMER,
    type: CONSUMED_EVENTS.withdrawalRefunded.type,
    parse: parseWithdrawalRefunded,
    invalid: "WithdrawalRefunded without a valid withdrawal id, user id and amount",
    transaction: (event, work: (repos: TenantRepositories) => Promise<void>) => deps.store.tenantTransaction(event.tenantId, work),
    apply: async (repos, refund, event, now) => {
      const withdrawal = await repos.withdrawals.get(refund.withdrawalId, { forUpdate: true });
      const fits = withdrawal?.userId === refund.userId && withdrawal.amount === refund.amount;
      if (withdrawal?.status !== "failed" || !fits) {
        const fields = { tenantId: event.tenantId, eventId: event.id, withdrawalId: refund.withdrawalId, status: withdrawal?.status ?? "unknown", fits };
        if (withdrawal?.status === "refunded" && fits) deps.logger.info(fields, "A WithdrawalRefunded came for a withdrawal that is refunded already");
        else deps.logger.error({ needsPerson: true, ...fields }, "A WithdrawalRefunded fits no failed withdrawal: dropped");
        return;
      }
      // The event goes on with the trace, if trading handed it on; if not, the withdrawal still knows it.
      await deps.traces.resume(withdrawal, "refund", () => repos.withdrawals.save(guardDomain(() => markRefunded(withdrawal, now))));
      repos.afterCommit(() => deps.counters.withdrawal("refunded", withdrawal.amount));
    },
  });
