import { parseTenantCreated } from "../domain/consumed-events.js";
import { CONSUMED_EVENTS } from "../domain/events.js";
import { UnprocessableEvent } from "./errors.js";
import type { ConsumedEventHandler, UseCaseDeps } from "./ports.js";

// The handlers of the events payments consumes (ADR-053). Each records the event id in the transaction of the change the
// event causes, so a redelivery changes nothing. A handler throws to get the event again (the database is down) and
// throws UnprocessableEvent for an event that can never be handled.

/** The inbox's consumer name, and the durable consumer's name on the broker. */
export const TENANT_CREATED_CONSUMER = "payments-tenant-created";

/** TenantCreated: the tenant's schema is made, migrated and registered in the transaction of the inbox record. */
export function tenantCreatedHandler(deps: UseCaseDeps): ConsumedEventHandler {
  return async (event) => {
    if (event.type !== CONSUMED_EVENTS.tenantCreated.type) throw new UnprocessableEvent(`Unexpected event type ${event.type}`);
    const created = parseTenantCreated(event);
    if (created === null) throw new UnprocessableEvent("TenantCreated without a valid tenant id");
    await deps.store.transaction(async (repositories) => {
      const now = deps.clock.now();
      if (!(await repositories.inbox.markProcessed(TENANT_CREATED_CONSUMER, { id: event.id, type: event.type }, now))) return;
      await repositories.tenants.provision(created.tenantId, now);
      deps.logger.info({ tenantId: created.tenantId, eventId: event.id }, "A tenant schema is ready");
    });
  };
}
