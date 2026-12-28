import { createHash } from "node:crypto";
import { natsSubject } from "../domain/events.js";
import type { CloudEvent, EventContext, EventName } from "../domain/events.js";
import { Paused, PaymentProviderRejected, PaymentProviderUnavailable, TooManyInADay, Unavailable, ValidationFailed } from "./errors.js";
import type { FlagName } from "./flags.js";
import type { Caller, Clock, IdGenerator, Logger, MadeSince, MoneyCounters, OutboxMessage, UserAndTenantLimits } from "./ports.js";

/** The longest user id (the identity provider's subject) a path or an event may name. */
export const USER_ID_MAX_LENGTH = 255;

/** Who calls a money use case: the tenant and the user come from the verified token, from nothing else. */
export interface TenantCaller extends Caller {
  tenantId: string;
}

/** 1 to 255 of A-Z a-z 0-9 . _ : -, the provider's own alphabet. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;

export function checkIdempotencyKey(key: unknown): asserts key is string {
  if (typeof key === "string" && IDEMPOTENCY_KEY_PATTERN.test(key)) return;
  const message = key === undefined ? "is required" : "must be 1 to 255 characters of A-Z a-z 0-9 . _ : -";
  throw new ValidationFailed([{ field: "Idempotency-Key", message }]);
}

/** Refuses a new deposit or withdrawal, and counts that. */
export function refusePaused(deps: { counters: MoneyCounters }, flag: FlagName): never {
  deps.counters.refused(flag);
  throw new Paused(flag);
}

/** A digest of what was asked for: the same key with another digest is a conflict. */
export const requestHash = (body: { amount: number }): string => createHash("sha256").update(JSON.stringify({ amount: body.amount })).digest("hex");

/** Waits that double with each attempt up to a ceiling: base, 2 x base, 4 x base ... */
export const backoffMs = (attempts: number, baseMs: number, maxMs: number): number => Math.min(maxMs, baseMs * 2 ** Math.min(attempts, 20));

export const addMs = (date: Date, ms: number): Date => new Date(date.getTime() + ms);

const DAY_MS = 24 * 3_600_000;

/**
 * Null while the user and the organization may make one more in this day, the refusal otherwise. Those that ended count
 * too, the rejected as well: each stays a row here, most of them an event that the broker keeps for 30 days, and the
 * stream has room for a certain number. A limit per hour did not hold: one organization could fill it within its limit.
 */
export async function dayUsedUp(
  deps: { clock: Clock; perDay: UserAndTenantLimits },
  rows: { countSince(userId: string, after: Date): Promise<MadeSince> },
  what: "deposits" | "withdrawals",
  userId: string,
): Promise<TooManyInADay | null> {
  const now = deps.clock.now();
  const made = await rows.countSince(userId, addMs(now, -DAY_MS));
  const refusal = (whose: "user" | "organization", oldest: Date | null) =>
    new TooManyInADay(what, whose, Math.max(1, Math.ceil((addMs(oldest ?? now, DAY_MS).getTime() - now.getTime()) / 1000)));
  if (made.user >= deps.perDay.perUser) return refusal("user", made.oldestOfUser);
  if (made.tenant >= deps.perDay.perTenant) return refusal("organization", made.oldestOfTenant);
  return null;
}

export const eventContext = (deps: { ids: IdGenerator }, caller: Caller, now: Date): EventContext => ({
  eventId: deps.ids.newId(),
  now,
  correlationId: caller.correlationId,
  causationId: caller.causationId,
});

/**
 * `trigger` (a webhook, a job) as the cause, but in the correlation of the request that made the deposit or withdrawal:
 * the request and the event that ends it share one id. A row from before the id was stored keeps the trigger's.
 */
export const inCorrelationOf = (record: { correlationId: string | null }, trigger: Caller): Caller => ({
  ...trigger,
  correlationId: record.correlationId ?? trigger.correlationId,
});

/** The outbox row of an event, written in the transaction of the change it reports. */
export const outboxMessage = (name: EventName, event: CloudEvent<unknown>, aggregateId: string, now: Date): OutboxMessage => ({
  id: event.id,
  aggregateId,
  subject: natsSubject(name, event.tenantid),
  type: event.type,
  payload: event,
  createdAt: now,
});

/** How long a caller waits after the provider failed: an outage passes by itself, a refusal needs a fix on our side. */
export const PROVIDER_RETRY_AFTER_SECONDS = { unavailable: 10, rejected: 60 } as const;

/**
 * A failed provider call as the 503 a caller can act on, logged by what it means: an outage as a warning, a refusal (a
 * wrong key, a call the provider does not take: our own bug or setting) as an error. Null for any other error.
 */
export function providerUnavailable(error: unknown, logger: Logger, what: string): Unavailable | null {
  if (error instanceof PaymentProviderUnavailable) {
    logger.warn({ err: error }, `The payment provider is unavailable: ${what}`);
    return new Unavailable("provider_unavailable", "The payment provider cannot be reached right now, try again shortly", PROVIDER_RETRY_AFTER_SECONDS.unavailable, { cause: error });
  }
  if (error instanceof PaymentProviderRejected) {
    logger.error({ err: error, status: error.status, providerCode: error.code }, `The payment provider refused a call: ${what}`);
    return new Unavailable("provider_unavailable", "The payment provider cannot take this request right now, try again later", PROVIDER_RETRY_AFTER_SECONDS.rejected, { cause: error });
  }
  return null;
}
