import { describe, expect, it } from "vitest";
import type { ReceivedEvent } from "../../src/domain/consumed-events.js";
import { TENANT_CREATED_CONSUMER, WITHDRAWAL_REFUNDED_CONSUMER, tenantCreatedHandler, withdrawalRefundedHandler } from "../../src/usecases/consumers.js";
import { TenantNotReady, UnprocessableEvent } from "../../src/usecases/errors.js";
import { sendPayouts } from "../../src/usecases/jobs.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, tenantCaller } from "../support/harness.js";
import { refunded, setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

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

describe("WithdrawalRefunded", () => {
  /** A withdrawal of 400 whose payout failed, waiting for its refund. */
  async function failedWithdrawal(saga: Saga) {
    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: "w", amount: 400 });
    saga.settings.payoutsFail = true;
    await sendPayouts(saga.deps, 20);
    return withdrawal;
  }

  it("ends the saga: the failed withdrawal is refunded, its reason stays, and the event is in the inbox", async () => {
    const saga = await setupSaga();
    const withdrawal = await failedWithdrawal(saga);

    await withdrawalRefundedHandler(saga.deps)(refunded(withdrawal.id));

    expect(saga.withdrawals()[0]).toMatchObject({ status: "refunded", reason: "forced", completedAt: saga.clock.now() });
    expect(saga.inbox()).toContainEqual(expect.objectContaining({ consumer: WITHDRAWAL_REFUNDED_CONSUMER, id: "evt-refund-1" }));
  });

  it("changes nothing for a redelivery", async () => {
    const saga = await setupSaga();
    const withdrawal = await failedWithdrawal(saga);
    const handle = withdrawalRefundedHandler(saga.deps);
    await handle(refunded(withdrawal.id));
    const before = saga.store.snapshot();

    await handle(refunded(withdrawal.id));

    expect(saga.store.snapshot()).toEqual(before);
  });

  it.each<[string, (id: string) => Partial<ReceivedEvent>]>([
    ["an unknown withdrawal", () => ({ data: { withdrawalId: "018f3c1e-7a00-7000-8000-000000000404", userId: "user-1", amount: 400 } })],
    ["another user", (id) => ({ data: { withdrawalId: id, userId: "user-2", amount: 400 } })],
    ["another amount", (id) => ({ data: { withdrawalId: id, userId: "user-1", amount: 401 } })],
  ])("drops a refund of %s, calls a person, and records it so it stays dropped", async (_case, fields) => {
    const saga = await setupSaga();
    const withdrawal = await failedWithdrawal(saga);

    await withdrawalRefundedHandler(saga.deps)(refunded(withdrawal.id, fields(withdrawal.id)));

    expect(saga.withdrawals()[0]?.status).toBe("failed");
    expect(saga.logger.lines).toContainEqual(
      expect.objectContaining({ level: "error", fields: expect.objectContaining({ needsPerson: true }), message: expect.stringContaining("fits no failed withdrawal") }),
    );
    expect(saga.inbox().map((row) => row.consumer)).toContain(WITHDRAWAL_REFUNDED_CONSUMER);
  });

  it("calls nobody for a second refund of a withdrawal that is refunded already", async () => {
    const saga = await setupSaga();
    const withdrawal = await failedWithdrawal(saga);
    await withdrawalRefundedHandler(saga.deps)(refunded(withdrawal.id));
    const before = saga.logger.lines.length;

    await withdrawalRefundedHandler(saga.deps)(refunded(withdrawal.id, { id: "018f3c1e-7a00-7000-8000-000000000999" }));

    expect(saga.withdrawals()[0]?.status).toBe("refunded");
    expect(saga.inbox()).toHaveLength(2);
    expect(saga.logger.lines.slice(before).every(({ level }) => level === "info")).toBe(true);
  });

  it("drops a refund of a withdrawal that did not fail", async () => {
    const saga = await setupSaga();
    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: "w", amount: 400 });

    await withdrawalRefundedHandler(saga.deps)(refunded(withdrawal.id));

    expect(saga.withdrawals()[0]?.status).toBe("debited");
  });

  it("refuses an event of another type or with broken data, and gets one of a tenant without a schema again", async () => {
    const saga = await setupSaga();
    const handle = withdrawalRefundedHandler(saga.deps);
    const id = "018f3c1e-7a00-7000-8000-000000000001";

    await expect(handle(refunded(id, { type: "si.chance.trading.OrderFilled.v1" }))).rejects.toBeInstanceOf(UnprocessableEvent);
    await expect(handle(refunded(id, { data: { withdrawalId: id, userId: "user-1", amount: "400" } }))).rejects.toBeInstanceOf(UnprocessableEvent);
    await expect(handle(refunded(id, { tenantId: NEW_TENANT }))).rejects.toBeInstanceOf(TenantNotReady);
  });
});
