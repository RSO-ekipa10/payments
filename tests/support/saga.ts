import type { ReceivedEvent } from "../../src/domain/consumed-events.js";
import type { ProviderEvent } from "../../src/usecases/provider-events.js";
import { TENANT_A, TENANT_B, createCore, provisionTenants } from "./harness.js";

/** The use cases' core with two tenants that have their schema, and readers of what the store holds. */
export async function setupSaga() {
  const core = createCore();
  await provisionTenants(core, TENANT_A, TENANT_B);
  const tenantRows = (tenantId: string) => core.store.snapshot().tenants.get(tenantId);
  return {
    ...core,
    deposits: (tenantId = TENANT_A) => tenantRows(tenantId)?.deposits ?? [],
    withdrawals: (tenantId = TENANT_A) => tenantRows(tenantId)?.withdrawals ?? [],
    outbox: () => core.store.snapshot().outbox,
    inbox: () => core.store.snapshot().inbox,
    providerEvents: () => core.store.snapshot().providerEvents,
  };
}

export type Saga = Awaited<ReturnType<typeof setupSaga>>;

let lastEvent = 0;

/** The provider's webhook about an object, each time with an event id of its own. */
export const eventAbout = (objectKind: ProviderEvent["objectKind"], objectId: string, type = "any.type"): ProviderEvent => ({
  id: `evt_${String(++lastEvent).padStart(24, "0")}`,
  type,
  objectKind,
  objectId,
  correlationId: "corr-webhook",
});

/** Trading's event that it gave 400 credits of user-1 back. */
export const refunded = (withdrawalId: string, fields: Partial<ReceivedEvent> = {}): ReceivedEvent => ({
  id: "evt-refund-1",
  type: "si.chance.trading.WithdrawalRefunded.v1",
  source: "/chance/trading",
  subject: `withdrawal/${withdrawalId}`,
  time: "2026-11-01T10:00:05.000Z",
  tenantId: TENANT_A,
  correlationId: "corr-9",
  causationId: "evt-failed",
  data: { withdrawalId, userId: "user-1", amount: 400 },
  ...fields,
});
