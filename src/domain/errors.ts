// A broken rule of the domain, with a stable code. What it means for a caller (a 400, a 409) is decided by the use
// cases, not here.
export type DomainErrorCode = "invalid_amount";

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    /** The input field the rule is about, when there is one. */
    readonly field?: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}
