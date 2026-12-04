// Text from outside (a webhook body, an event of another service, an upstream error) on its way into PostgreSQL.

// With the u flag, \p{Cs} matches only a surrogate that is not half of a whole pair.
const HALF_PAIR = /\p{Cs}/u;
const HALF_PAIRS = /\p{Cs}/gu;
const REPLACEMENT = "�";

/** The most of an error text a deposit or withdrawal keeps in last_error. */
export const LAST_ERROR_MAX_LENGTH = 500;

/**
 * Whether PostgreSQL keeps the text exactly. NUL is refused by text and jsonb, so an insert with it fails on every
 * redelivery of the same event; half a surrogate pair is a valid JavaScript string (and JSON "\ud800"), but the driver
 * sends UTF-8, which turns it into U+FFFD, and jsonb refuses the escape.
 */
export const isStorableText = (value: string): boolean => !value.includes("\u0000") && !HALF_PAIR.test(value);

/**
 * A text this service writes from something outside, made storable: cut to `maxLength` UTF-16 units first (a cut can
 * split a pair), then every NUL and every half pair becomes U+FFFD.
 */
export const toStorableText = (value: string, maxLength: number): string =>
  value.slice(0, maxLength).replace(HALF_PAIRS, REPLACEMENT).replaceAll("\u0000", REPLACEMENT);
