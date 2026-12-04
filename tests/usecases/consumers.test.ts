import { describe, expect, it } from "vitest";
import type { ReceivedEvent } from "../../src/domain/consumed-events.js";
import { UnprocessableEvent } from "../../src/usecases/errors.js";
import { TENANT_CREATED_CONSUMER, tenantCreatedHandler } from "../../src/usecases/consumers.js";
import { TENANT_A } from "../support/harness.js";
import { setupSaga } from "../support/saga.js";

const NEW_TENANT = "018f3c1e-7a00-7000-8000-0000000000cc";

const tenantCreated = (fields: Partial<ReceivedEvent> = {}): ReceivedEvent => ({
  id: "evt-1",
  type: "si.chance.tenants.TenantCreated.v1",
  source: "/chance/tenants",
  subject: `tenant/${NEW_TENANT}`,
  time: "2026-11-01T10:00:00.000Z",
  tenantId: NEW_TENANT,
  correlationId: "corr-1",
  causationId: "req-1",
  data: { tenantId: NEW_TENANT, name: "Initech", slug: "initech" },
  ...fields,
});

describe("TenantCreated", () => {
  it("gives the tenant its schema and records the event in the same transaction", async () => {
    const saga = await setupSaga();

    await tenantCreatedHandler(saga.deps)(tenantCreated());

    await expect(saga.store.repositories.tenants.exists(NEW_TENANT)).resolves.toBe(true);
    expect(saga.inbox()).toEqual([{ consumer: TENANT_CREATED_CONSUMER, id: "evt-1", type: "si.chance.tenants.TenantCreated.v1", at: saga.clock.now() }]);
    expect(saga.logger.lines).toContainEqual(expect.objectContaining({ level: "info", fields: { tenantId: NEW_TENANT, eventId: "evt-1" } }));
  });

  it("changes nothing for a redelivery, and is harmless for the same tenant under another event id", async () => {
    const saga = await setupSaga();
    const handle = tenantCreatedHandler(saga.deps);
    await handle(tenantCreated());
    const before = saga.store.snapshot();

    await handle(tenantCreated());
    expect(saga.store.snapshot()).toEqual(before);

    await handle(tenantCreated({ id: "evt-2" }));
    await expect(saga.store.repositories.tenants.list()).resolves.toContain(NEW_TENANT);
    expect(saga.inbox()).toHaveLength(2);
  });

  it.each<[string, Partial<ReceivedEvent>]>([
    ["another type", { type: "si.chance.tenants.MemberJoined.v1" }],
    ["no tenant id in the data", { data: { name: "Initech" } }],
    ["a data tenant other than the envelope's", { data: { tenantId: TENANT_A } }],
  ])("drops an event with %s, and records nothing", async (_case, fields) => {
    const saga = await setupSaga();

    await expect(tenantCreatedHandler(saga.deps)(tenantCreated(fields))).rejects.toBeInstanceOf(UnprocessableEvent);
    expect(saga.inbox()).toEqual([]);
  });

  it("leaves no inbox record behind when the schema cannot be made: both or neither", async () => {
    const saga = await setupSaga();
    const transaction = saga.store.transaction.bind(saga.store);
    saga.store.transaction = (work) =>
      transaction((repositories) => work({ ...repositories, tenants: { ...repositories.tenants, provision: () => Promise.reject(new Error("disk full")) } }));

    await expect(tenantCreatedHandler(saga.deps)(tenantCreated())).rejects.toThrow("disk full");
    expect(saga.inbox()).toEqual([]);
  });
});
