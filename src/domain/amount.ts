import { DomainError } from "./errors.js";

// 1 credit = 1 EUR cent, in every place an amount appears: the API, the tables, the events, the debit at trading and
// the payment provider. It is always one positive integer called "amount", so nothing ever converts. The bounds are
// the provider's.
export const AMOUNT_MIN = 1;
export const AMOUNT_MAX = 1_000_000;
/** What every call to the provider is in. */
export const CURRENCY = "EUR";

export const isValidAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= AMOUNT_MIN && value <= AMOUNT_MAX;

/** The amount, or a DomainError naming `field`: a string, a fraction, 0 and anything negative are refused alike. */
export function parseAmount(value: unknown, field = "amount"): number {
  if (isValidAmount(value)) return value;
  throw new DomainError("invalid_amount", `${field} must be an integer from ${AMOUNT_MIN} to ${AMOUNT_MAX}`, field);
}
