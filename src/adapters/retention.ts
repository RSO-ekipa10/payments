export const DAY_MS = 24 * 3_600_000;

/**
 * The default of STREAM_MAX_AGE_DAYS: how long the PAYMENTS stream keeps a message, and how long the outbox keeps a row
 * after publishing it (a row older than the stream's messages helps nobody). 30 days rather than 7, so a service deployed
 * later still reads the older events (decision of 2026-11-11); every service of the platform sets the same.
 */
export const DEFAULT_STREAM_MAX_AGE_DAYS = 30;

/** The same in milliseconds, for the NATS adapter and the relay, which do not import each other. */
export const PUBLISHED_RETENTION_MS = DEFAULT_STREAM_MAX_AGE_DAYS * DAY_MS;

/**
 * The default of STREAM_MAX_MIB, the room of the PAYMENTS stream in the broker's store. The services share that store, so
 * their sizes together have to stay below it: the broker refuses a stream whose size no longer fits.
 */
export const DEFAULT_STREAM_MAX_MIB = 192;

/** However short the streams are set, a provider webhook id is kept at least this long. */
const MIN_ID_RETENTION_MS = 30 * DAY_MS;

/**
 * How long the ids of handled events (inbox) and of received webhooks are kept. The streams payments consumes keep their
 * messages STREAM_MAX_AGE_DAYS, and a consumer made anew reads them from the start, so an id has to outlive its message,
 * by a day for clock differences and a consumer that was down: purged earlier, the same event would be handled twice.
 */
export const idRetentionMs = (streamMaxAgeDays: number): number => Math.max(MIN_ID_RETENTION_MS, (streamMaxAgeDays + 1) * DAY_MS);
