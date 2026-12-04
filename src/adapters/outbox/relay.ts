import type { Clock, EventPublisher, Logger, Store } from "../../usecases/ports.js";
import { PUBLISHED_RETENTION_MS } from "../retention.js";

export interface RelayOptions {
  store: Store;
  publisher: EventPublisher;
  clock: Clock;
  logger: Logger;
  /** The pause between polls while there is nothing to publish. */
  pollMs: number;
  /** Rows per claim; 50 when not given. */
  batchSize?: number;
  /** The longest pause after failures; 30 s when not given. */
  maxBackoffMs?: number;
  /** How long a published row stays: as long as the stream keeps the event, so a replay can still find its row. */
  retentionMs?: number;
  /** The least time between two purges; an hour when not given. */
  purgeEveryMs?: number;
}

export interface RunResult {
  published: number;
  failed: boolean;
}

/**
 * The relay of the transactional outbox (REL-01, ADR-031). Each poll claims a batch of unpublished rows in one
 * transaction, publishes them oldest first and marks each one published. With several replicas only one relay gets
 * rows at a time: the claim of the others comes back empty until its transaction ends, so the order holds across
 * instances too. Published rows are deleted once they are older than the retention, at most once per purgeEveryMs. The first failed publish ends the batch, so a
 * later event never overtakes an earlier one: the row counts the attempt and the loop backs off. Delivery is at least
 * once, and the event id is the message id that the broker and the consumers drop repeats by.
 */
export class OutboxRelay {
  private readonly batchSize: number;
  private readonly maxBackoffMs: number;
  private readonly retentionMs: number;
  private readonly purgeEveryMs: number;
  private lastPurgeMs: number | null = null;
  private failures = 0;
  private loop: Promise<void> | null = null;
  private stopped = false;
  private interrupt: (() => void) | null = null;

  constructor(private readonly options: RelayOptions) {
    this.batchSize = options.batchSize ?? 50;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.retentionMs = options.retentionMs ?? PUBLISHED_RETENTION_MS;
    this.purgeEveryMs = options.purgeEveryMs ?? 3_600_000;
  }

  /**
   * Deletes what is past the retention, unless the last purge is more recent than purgeEveryMs (the first one runs at
   * once). A failed purge counts as one too, so a database that is down is not asked again at every poll.
   */
  async purgeIfDue(): Promise<number> {
    const { store, clock, logger } = this.options;
    const now = clock.now().getTime();
    if (this.lastPurgeMs !== null && now - this.lastPurgeMs < this.purgeEveryMs) return 0;
    this.lastPurgeMs = now;
    const purged = await store.repositories.outbox.purgePublished(new Date(now - this.retentionMs));
    if (purged > 0) logger.info({ purged }, "Deleted published events past the retention from the outbox");
    return purged;
  }

  runOnce(): Promise<RunResult> {
    const { store, publisher, clock, logger } = this.options;
    return store.transaction(async ({ outbox }) => {
      let published = 0;
      for (const row of await outbox.claimBatch(this.batchSize)) {
        try {
          await publisher.publish(row.subject, row.payload, row.id);
        } catch (error) {
          await outbox.markFailed(row.id, error instanceof Error ? error.message : String(error));
          logger.warn({ eventId: row.id, subject: row.subject, attempts: row.attempts + 1, err: error }, "Could not publish an event");
          return { published, failed: true };
        }
        // A failing mark rolls the batch back; its events go out again and the consumers drop the repeats.
        await outbox.markPublished(row.id, clock.now());
        published += 1;
      }
      return { published, failed: false };
    });
  }

  /** Polls in the background until stop(). */
  start(): void {
    if (this.loop !== null) return;
    this.stopped = false;
    this.loop = this.run();
  }

  /** Ends the loop once the poll in progress is done. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.interrupt?.();
    await this.loop;
    this.loop = null;
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      const result = await this.runOnce().catch((error: unknown) => {
        this.options.logger.error({ err: error }, "The outbox relay could not read the outbox");
        return null;
      });
      await this.purgeIfDue().catch((error: unknown) => {
        this.options.logger.warn({ err: error }, "Could not delete the published events past the retention; trying again later");
      });
      const delay = this.delayAfter(result);
      if (delay > 0 && !this.stopped) await this.pause(delay);
    }
  }

  private delayAfter(result: RunResult | null): number {
    if (result === null || result.failed) {
      this.failures += 1;
      return this.backoff();
    }
    this.failures = 0;
    // A full batch: more rows are probably waiting.
    return result.published >= this.batchSize ? 0 : this.options.pollMs;
  }

  /** Doubles with each failure in a row up to maxBackoffMs, with jitter, so that replicas do not retry in step. */
  private backoff(): number {
    const ceiling = Math.min(this.maxBackoffMs, this.options.pollMs * 2 ** Math.min(this.failures, 16));
    return Math.round(ceiling * (0.5 + Math.random() / 2));
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.interrupt = null;
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.interrupt = wake;
    });
  }
}
