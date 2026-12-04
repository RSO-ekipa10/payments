import { createHash } from "node:crypto";
import { natsSubject } from "../domain/events.js";
import type { CloudEvent, EventContext, EventName } from "../domain/events.js";
import { ValidationFailed } from "./errors.js";
import type { Caller, IdGenerator, OutboxMessage } from "./ports.js";

/** The longest user id (the identity provider's subject) a path or an event may name. */
export const USER_ID_MAX_LENGTH = 255;

/** Who calls a money use case: the tenant and the user come from the verified token, from nothing else. */
export interface TenantCaller extends Caller {
  tenantId: string;
}

/** 1 to 255 of A-Z a-z 0-9 . _ : -, the provider's own alphabet. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;

export function checkIdempotencyKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new ValidationFailed([{ field: "Idempotency-Key", message: "must be 1 to 255 characters of A-Z a-z 0-9 . _ : -" }]);
  }
}

/** A digest of what was asked for: the same key with another digest is a conflict. */
export const requestHash = (body: { amount: number }): string => createHash("sha256").update(JSON.stringify({ amount: body.amount })).digest("hex");

/** Waits that double with each attempt up to a ceiling: base, 2 x base, 4 x base ... */
export const backoffMs = (attempts: number, baseMs: number, maxMs: number): number => Math.min(maxMs, baseMs * 2 ** Math.min(attempts, 20));

export const addMs = (date: Date, ms: number): Date => new Date(date.getTime() + ms);

export const eventContext = (deps: { ids: IdGenerator }, caller: Caller, now: Date): EventContext => ({
  eventId: deps.ids.newId(),
  now,
  correlationId: caller.correlationId,
  causationId: caller.causationId,
});

/** The outbox row of an event, written in the transaction of the change it reports (REL-01). */
export const outboxMessage = (name: EventName, event: CloudEvent<unknown>, aggregateId: string, now: Date): OutboxMessage => ({
  id: event.id,
  aggregateId,
  subject: natsSubject(name, event.tenantid),
  type: event.type,
  payload: event,
  createdAt: now,
});
