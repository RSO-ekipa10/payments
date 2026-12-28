import { DomainError } from "../domain/errors.js";
import type { FlagName } from "./flags.js";

// Errors of the use cases, free of any transport. Only src/web turns them into HTTP status codes.
export type UseCaseErrorKind = "validation" | "not_found" | "conflict" | "unprocessable" | "too_many" | "unavailable";

export interface FieldError {
  field: string;
  message: string;
}

export class UseCaseError extends Error {
  constructor(
    readonly kind: UseCaseErrorKind,
    /** Stable code a client can act on, e.g. "idempotency_key_reused". */
    readonly code: string,
    message: string,
    readonly fields: readonly FieldError[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ValidationFailed extends UseCaseError {
  constructor(fields: readonly FieldError[], message = "The request is invalid") {
    super("validation", "validation_failed", message, fields);
  }
}

export class NotFound extends UseCaseError {
  constructor(code: string, message: string) {
    super("not_found", code, message);
  }
}

export class Conflict extends UseCaseError {
  constructor(code: string, message: string) {
    super("conflict", code, message);
  }
}

/** The Idempotency-Key came before with another body. No retry helps, unlike a conflict that may pass. */
export class IdempotencyKeyReused extends UseCaseError {
  constructor() {
    super("unprocessable", "idempotency_key_reused", "The Idempotency-Key was used before with another request body");
  }
}

/** How long a caller waits before asking again for a tenant whose schema is still being made. */
export const TENANT_NOT_READY_RETRY_SECONDS = 5;

/**
 * Something the request needs is missing right now: a tenant without its schema yet, or a service that is down. The
 * adapters' own errors (PaymentProviderUnavailable below) say only what failed; a use case decides whether the request
 * becomes this one. The caller asks again after `retryAfterSeconds`; the web layer answers 503 with Retry-After.
 */
export class Unavailable extends UseCaseError {
  constructor(
    code: string,
    message: string,
    readonly retryAfterSeconds: number,
    options?: ErrorOptions,
  ) {
    super("unavailable", code, message, [], options);
  }
}

/** The tenant has no schema yet: its TenantCreated is not handled. Answered 503 with Retry-After. */
export class TenantNotReady extends Unavailable {
  constructor(readonly tenantId: string) {
    super("tenant_not_ready", "The tenant is not ready yet, try again shortly", TENANT_NOT_READY_RETRY_SECONDS);
  }
}

/** What a paused deposit or withdrawal asks the caller to wait: someone switched it off, so nobody knows the end. */
export const PAUSED_RETRY_AFTER_SECONDS = 300;

/** The flag is off: a new one is refused before anything is stored or anybody is called. Its key stays unused. */
export class Paused extends Unavailable {
  constructor(readonly flag: FlagName) {
    super(`${flag}_paused`, `New ${flag} are paused for now; try again later`, PAUSED_RETRY_AFTER_SECONDS);
  }
}

/** Trading answered 409: too few credits. The withdrawal is stored as rejected, so the answer names it. */
export class InsufficientCredits extends Conflict {
  constructor(readonly withdrawalId: string) {
    super("insufficient_credits", "The user has too few credits for this withdrawal");
  }
}

/** Too many deposits that nobody has paid yet, of the user or of the whole organization. Paying, cancelling or 30 minutes end one. */
export class TooManyOpenDeposits extends Conflict {
  constructor(whose: "user" | "organization") {
    super(
      "too_many_open_deposits",
      whose === "user"
        ? "The user has too many deposits that are not paid yet: pay or cancel one, or wait until they expire"
        : "The organization has too many deposits that are not paid yet; try again once some are paid or expire",
    );
  }
}

/**
 * As many as an hour allows, of the user or of the whole organization. Nothing is stored and the key stays unused; the
 * web layer answers 429 with Retry-After, the time until the oldest one is an hour old.
 */
export class TooManyInAnHour extends UseCaseError {
  constructor(
    what: "deposits" | "withdrawals",
    whose: "user" | "organization",
    readonly retryAfterSeconds: number,
  ) {
    super("too_many", `too_many_${what}`, `The ${whose} has made too many ${what} in the last hour; try again later`);
  }
}

/** How long a caller waits after trading could not even be asked. */
export const TRADING_RETRY_AFTER_SECONDS = 10;

/**
 * Nothing could be sent to trading (its circuit was open, or too many debits were under way), so nothing was debited. The
 * withdrawal is stored as rejected: a new one, with another Idempotency-Key, is the way on.
 */
export class TradingUnavailable extends Unavailable {
  constructor(readonly withdrawalId: string) {
    super("trading_unavailable", "Trading cannot be reached right now and nothing was debited; try again shortly", TRADING_RETRY_AFTER_SECONDS);
  }
}

/** A consumed event that can never be handled (a wrong type, data the contract does not allow): it is dropped. */
export class UnprocessableEvent extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnprocessableEvent";
  }
}

/**
 * The provider cannot be used now: no answer, too slow, 429, 5xx, an answer the contract does not know, an open circuit,
 * too many calls under way.
 */
export class PaymentProviderUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PaymentProviderUnavailable";
  }
}

/** The provider refused the call with a 4xx: the call (or the API key) is wrong, so the same call fails again. */
export class PaymentProviderRejected extends Error {
  constructor(
    readonly status: number,
    /** The problem's `code`, when the provider sent one. */
    readonly code: string | null,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 409 idempotency_key_reused: the key, a deposit or withdrawal id, came before with another body. */
export class PaymentProviderKeyReused extends PaymentProviderRejected {
  constructor(message: string, options?: ErrorOptions) {
    super(409, "idempotency_key_reused", message, options);
  }
}

/** What a broken domain rule means for the caller. */
export function fromDomainError(error: DomainError): UseCaseError {
  switch (error.code) {
    case "invalid_amount":
      return new ValidationFailed([{ field: error.field ?? "amount", message: error.message }]);
    case "illegal_transition":
      return new Conflict("illegal_transition", error.message);
  }
}

/** Runs domain code; a broken rule comes out as the use-case error a caller can act on, anything else as it is. */
export function guardDomain<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw error instanceof DomainError ? fromDomainError(error) : error;
  }
}
