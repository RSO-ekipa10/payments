import { DomainError } from "../domain/errors.js";

// Errors of the use cases, free of any transport. Only src/web turns them into HTTP status codes.
export type UseCaseErrorKind = "validation" | "not_found" | "conflict" | "unavailable";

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

/** How long a caller waits before asking again for a tenant whose schema is still being made. */
export const TENANT_NOT_READY_RETRY_SECONDS = 5;

/**
 * Something the request needs is missing right now (a tenant without its schema yet, a dependency whose circuit is
 * open). The caller asks again after `retryAfterSeconds`; the web layer answers 503 with Retry-After.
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

/** A consumed event that can never be handled (a wrong type, data the contract does not allow): it is dropped. */
export class UnprocessableEvent extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnprocessableEvent";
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
