import { describe, expect, it } from "vitest";
import { DEPOSIT_FAILURE_REASONS } from "../../src/domain/deposit.js";
import {
  CONSUMED_EVENTS,
  depositFailedEvent,
  depositSucceededEvent,
  eventType,
  natsSubject,
  withdrawalFailedEvent,
  withdrawalSucceededEvent,
} from "../../src/domain/events.js";
import type { EventName } from "../../src/domain/events.js";
import { WITHDRAWAL_FAILURE_REASONS } from "../../src/domain/withdrawal.js";
import { asyncapi, eventErrors } from "../support/contracts.js";

const TENANT = "018f3c1e-7a00-7000-8000-0000000000aa";
const ctx = { eventId: "018f3c1e-7a00-7000-8000-000000000e01", now: new Date("2026-11-01T10:00:00.000Z"), correlationId: "corr-1", causationId: "req-1" };
const at = new Date("2026-11-01T09:59:00.000Z");
const deposit = { id: "018f3c1e-7a00-7000-8000-0000000000d1", tenantId: TENANT, userId: "user-1", amount: 2500 };
const withdrawal = { id: "018f3c1e-7a00-7000-8000-0000000000e1", tenantId: TENANT, userId: "user-1", amount: 900 };

describe("published events", () => {
  it("are whole CloudEvents with the deposit or withdrawal as subject and the context's ids", () => {
    expect(depositSucceededEvent(deposit, at, ctx)).toEqual({
      specversion: "1.0",
      id: ctx.eventId,
      source: "/chance/payments",
      type: "si.chance.payments.DepositSucceeded.v1",
      subject: `deposit/${deposit.id}`,
      time: "2026-11-01T10:00:00.000Z",
      datacontenttype: "application/json",
      tenantid: TENANT,
      correlationid: "corr-1",
      causationid: "req-1",
      data: { depositId: deposit.id, tenantId: TENANT, userId: "user-1", amount: 2500, succeededAt: "2026-11-01T09:59:00.000Z" },
    });
    expect(withdrawalSucceededEvent(withdrawal, at, ctx)).toMatchObject({ subject: `withdrawal/${withdrawal.id}`, data: { withdrawalId: withdrawal.id, paidOutAt: at.toISOString() } });
  });

  it("match their schemas in contracts/asyncapi.yaml, with every failure reason", () => {
    expect(eventErrors("DepositSucceededEvent", depositSucceededEvent(deposit, at, ctx))).toEqual([]);
    expect(eventErrors("WithdrawalSucceededEvent", withdrawalSucceededEvent(withdrawal, at, ctx))).toEqual([]);
    for (const reason of DEPOSIT_FAILURE_REASONS) expect(eventErrors("DepositFailedEvent", depositFailedEvent(deposit, reason, at, ctx)), reason).toEqual([]);
    for (const reason of WITHDRAWAL_FAILURE_REASONS) expect(eventErrors("WithdrawalFailedEvent", withdrawalFailedEvent(withdrawal, reason, at, ctx)), reason).toEqual([]);
  });

  it("carry ids and amounts, and nothing about the person", () => {
    const keys = Object.keys(withdrawalFailedEvent(withdrawal, "forced", at, ctx).data).sort();
    expect(keys).toEqual(["amount", "failedAt", "reason", "tenantId", "userId", "withdrawalId"]);
  });

  it("go out under chance.payments.<Event>.<tenantId>, one channel per event in the contract", () => {
    const names: EventName[] = ["DepositSucceeded", "DepositFailed", "WithdrawalSucceeded", "WithdrawalFailed"];
    const published = names.map((name) => natsSubject(name, "{tenantId}"));
    const addresses = Object.values(asyncapi["channels"] as Record<string, { address: string }>).map((channel) => channel.address);
    expect(addresses).toEqual(expect.arrayContaining(published));
    expect(eventType("DepositFailed")).toBe("si.chance.payments.DepositFailed.v1");
  });

  it("are consumed from the streams and subjects the contract names", () => {
    const addresses = Object.values(asyncapi["channels"] as Record<string, { address: string }>).map((channel) => channel.address);
    for (const consumed of Object.values(CONSUMED_EVENTS)) expect(addresses).toContain(`${consumed.subjectPrefix}.{tenantId}`);
  });
});
