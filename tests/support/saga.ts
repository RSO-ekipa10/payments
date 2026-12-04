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
