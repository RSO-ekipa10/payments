import type { DepositFailureReason } from "./deposit.js";
import type { WithdrawalFailureReason } from "./withdrawal.js";

// Integration events: CloudEvents 1.0 in structured JSON, as contracts/asyncapi.yaml describes them. They carry ids and
// amounts (EUR cents), never a name or an e-mail address: audit stores every event with its data.
export const EVENT_SOURCE = "/chance/payments";
export const SUBJECT_PREFIX = "chance.payments";

/** Published on the stream PAYMENTS. */
export type EventName = "DepositSucceeded" | "DepositFailed" | "WithdrawalSucceeded" | "WithdrawalFailed";

/** Consumed: TenantCreated from tenants, and WithdrawalRefunded from trading (a proposal to its owner). */
export const CONSUMED_EVENTS = {
  tenantCreated: { stream: "TENANTS", subjectPrefix: "chance.tenants.TenantCreated", type: "si.chance.tenants.TenantCreated.v1" },
  withdrawalRefunded: { stream: "TRADING", subjectPrefix: "chance.trading.WithdrawalRefunded", type: "si.chance.trading.WithdrawalRefunded.v1" },
} as const;

export interface CloudEvent<TData> {
  specversion: "1.0";
  id: string;
  source: typeof EVENT_SOURCE;
  type: string;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  tenantid: string;
  correlationid: string;
  causationid: string;
  data: TData;
}

/** What the use case writing the event knows about it. */
export interface EventContext {
  eventId: string;
  now: Date;
  correlationId: string;
  causationId: string;
}

/** Whose money and how much: the same in all four events. */
interface Owner {
  tenantId: string;
  userId: string;
  amount: number;
}

export interface DepositSucceededData extends Owner {
  depositId: string;
  succeededAt: string;
}

export interface DepositFailedData extends Owner {
  depositId: string;
  reason: DepositFailureReason;
  failedAt: string;
}

export interface WithdrawalSucceededData extends Owner {
  withdrawalId: string;
  paidOutAt: string;
}

export interface WithdrawalFailedData extends Owner {
  withdrawalId: string;
  reason: WithdrawalFailureReason;
  failedAt: string;
}

/** Of tenants' TenantCreated, payments needs only the id. */
export interface TenantCreatedData {
  tenantId: string;
}

/** Trading's WithdrawalRefunded: the credits of a failed withdrawal are back with the user. */
export interface WithdrawalRefundedData {
  withdrawalId: string;
  userId: string;
  amount: number;
}

export const eventType = (name: EventName): string => `si.chance.payments.${name}.v1`;

/** chance.payments.<Event>.<tenantId>, so a consumer can subscribe per tenant. */
export const natsSubject = (name: EventName, tenantId: string): string => `${SUBJECT_PREFIX}.${name}.${tenantId}`;

type Movement = Owner & { id: string };

const ownerOf = ({ tenantId, userId, amount }: Movement): Owner => ({ tenantId, userId, amount });

function cloudEvent<TData>(name: EventName, subject: string, tenantId: string, ctx: EventContext, data: TData): CloudEvent<TData> {
  return {
    specversion: "1.0",
    id: ctx.eventId,
    source: EVENT_SOURCE,
    type: eventType(name),
    subject,
    time: ctx.now.toISOString(),
    datacontenttype: "application/json",
    tenantid: tenantId,
    correlationid: ctx.correlationId,
    causationid: ctx.causationId,
    data,
  };
}

export const depositSucceededEvent = (deposit: Movement, succeededAt: Date, ctx: EventContext): CloudEvent<DepositSucceededData> =>
  cloudEvent("DepositSucceeded", `deposit/${deposit.id}`, deposit.tenantId, ctx, { depositId: deposit.id, ...ownerOf(deposit), succeededAt: succeededAt.toISOString() });

export const depositFailedEvent = (deposit: Movement, reason: DepositFailureReason, failedAt: Date, ctx: EventContext): CloudEvent<DepositFailedData> =>
  cloudEvent("DepositFailed", `deposit/${deposit.id}`, deposit.tenantId, ctx, { depositId: deposit.id, ...ownerOf(deposit), reason, failedAt: failedAt.toISOString() });

export const withdrawalSucceededEvent = (withdrawal: Movement, paidOutAt: Date, ctx: EventContext): CloudEvent<WithdrawalSucceededData> =>
  cloudEvent("WithdrawalSucceeded", `withdrawal/${withdrawal.id}`, withdrawal.tenantId, ctx, {
    withdrawalId: withdrawal.id,
    ...ownerOf(withdrawal),
    paidOutAt: paidOutAt.toISOString(),
  });

export const withdrawalFailedEvent = (withdrawal: Movement, reason: WithdrawalFailureReason, failedAt: Date, ctx: EventContext): CloudEvent<WithdrawalFailedData> =>
  cloudEvent("WithdrawalFailed", `withdrawal/${withdrawal.id}`, withdrawal.tenantId, ctx, {
    withdrawalId: withdrawal.id,
    ...ownerOf(withdrawal),
    reason,
    failedAt: failedAt.toISOString(),
  });
