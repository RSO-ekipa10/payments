import type { Clock, EventPublisher, Logger, Store } from "../../usecases/ports.js";
import { PollingLoop, atMostEvery } from "../polling-loop.js";
import { PUBLISHED_RETENTION_MS } from "../retention.js";
import { publishInTrace } from "../tracing/events.js";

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
 * The relay of the transactional outbox (ADR-031). Each poll claims a batch of unpublished rows in one
 * transaction, publishes them oldest first and marks each one published. With several replicas only one relay gets
 * rows at a time: the claim of the others comes back empty until its transaction ends, so the order holds across
 * instances too. The first failed publish ends the batch, so a later event never overtakes an earlier one: the row
 * counts the attempt and the loop backs off. Delivery is at least once, and the event id is the message id that the
 * broker and the consumers drop repeats by. Published rows past the retention are deleted, at most once per
 * purgeEveryMs.
 */
export class OutboxRelay {
  private readonly batchSize: number;
  private readonly loop: PollingLoop;
  /** Deletes what is past the retention, unless the last purge (a failed one too) was less than purgeEveryMs ago. */
  readonly purgeIfDue: () => Promise<number>;

  constructor(private readonly options: RelayOptions) {
    this.batchSize = options.batchSize ?? 50;
    const { store, clock, logger } = options;
    const retentionMs = options.retentionMs ?? PUBLISHED_RETENTION_MS;
    this.purgeIfDue = atMostEvery(options.purgeEveryMs ?? 3_600_000, () => clock.now().getTime(), async () => {
      const purged = await store.repositories.outbox.purgePublished(new Date(clock.now().getTime() - retentionMs));
      if (purged > 0) logger.info({ purged }, "Deleted published events past the retention from the outbox");
      return purged;
    });
    this.loop = new PollingLoop({
      name: "outbox relay",
      logger,
      pollMs: options.pollMs,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      pass: async () => {
        const { published, failed } = await this.runOnce();
        if (failed) return "failed";
        // A full batch: more rows are probably waiting.
        return published >= this.batchSize ? "more" : "idle";
      },
      afterPass: () => this.purgeIfDue(),
    });
  }

  runOnce(): Promise<RunResult> {
    const { store, publisher, clock, logger } = this.options;
    return store.transaction(async ({ outbox }) => {
      let published = 0;
      for (const row of await outbox.claimBatch(this.batchSize)) {
        try {
          await publishInTrace(row, (headers) => publisher.publish(row.subject, row.payload, row.id, headers));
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
    this.loop.start();
  }

  /** Ends the loop once the poll in progress is done. */
  stop(): Promise<void> {
    return this.loop.stop();
  }
}
