import { reportWaitingWithdrawals, runDueWork } from "../../usecases/jobs.js";
import type { JobCounts, Stopped } from "../../usecases/jobs.js";
import type { PaymentsDeps } from "../../usecases/ports.js";
import { PollingLoop, atMostEvery } from "../polling-loop.js";
import { DEFAULT_STREAM_MAX_AGE_DAYS, idRetentionMs } from "../retention.js";

export interface JobRunnerOptions {
  deps: PaymentsDeps;
  /** The pause after a pass that found nothing more to do. */
  pollMs: number;
  /** Rows per tenant and job in one pass; 20 when not given. */
  batchSize?: number;
  /** The longest pause after failed passes; 30 s when not given. */
  maxBackoffMs?: number;
  /** How long the ids of consumed events and of webhooks are kept; by default as long as the default stream needs. */
  retentionMs?: number;
  /** The least time between two purges of those ids; an hour when not given. */
  purgeEveryMs?: number;
}

/**
 * How often a tenant may come up for the look for withdrawals that wait too long, and how long after the start the first
 * does: by then the passes have paid what only waited for this service.
 */
const REPORT_EVERY_MS = 600_000;
/** How many of a tenant the look names. */
const REPORT_LIMIT = 100;

/**
 * Runs the background jobs (src/usecases/jobs.ts) in a loop: again at once after a full batch, after pollMs otherwise,
 * backing off when a pass fails. After a pass it deletes the old ids of the inbox and of the webhooks, and once a day it
 * looks for each tenant's withdrawals that wait too long. One runner per process; replicas are kept apart by the jobs' leases, not here.
 */
export class JobRunner {
  private readonly batchSize: number;
  private readonly loop: PollingLoop;
  /** Deletes the ids past the retention, unless the last purge (a failed one too) was less than purgeEveryMs ago. */
  readonly purgeIfDue: () => Promise<number>;
  private readonly reportIfDue: () => Promise<number>;

  constructor(private readonly options: JobRunnerOptions) {
    this.batchSize = options.batchSize ?? 20;
    const { store, clock, logger } = options.deps;
    const retentionMs = options.retentionMs ?? idRetentionMs(DEFAULT_STREAM_MAX_AGE_DAYS);
    this.purgeIfDue = atMostEvery(options.purgeEveryMs ?? 3_600_000, () => clock.now().getTime(), async () => {
      const olderThan = new Date(clock.now().getTime() - retentionMs);
      const purged = (await store.repositories.inbox.purgeProcessed(olderThan)) + (await store.repositories.providerEvents.purgeReceived(olderThan));
      if (purged > 0) logger.info({ purged }, "Deleted old ids of consumed events and webhooks");
      return purged;
    });
    const lookedAt = new Map<string, number>();
    this.reportIfDue = atMostEvery(REPORT_EVERY_MS, () => clock.now().getTime(), () => reportWaitingWithdrawals(options.deps, REPORT_LIMIT, lookedAt), "later");
    this.loop = new PollingLoop({
      name: "background jobs",
      logger,
      pollMs: options.pollMs,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      pass: async (stopped) => {
        const counts = await this.runOnce(stopped);
        return Math.max(counts.deposits, counts.debits, counts.payouts) >= this.batchSize ? "more" : "idle";
      },
      afterPass: async () => {
        await this.reportIfDue();
        await this.purgeIfDue();
      },
    });
  }

  /** One pass of every job. */
  runOnce(stopped?: Stopped): Promise<JobCounts> {
    return runDueWork(this.options.deps, this.batchSize, stopped);
  }

  start(): void {
    this.loop.start();
  }

  /** Stops the loop and waits for the row in hand; the others that were claimed come due again when their lease ends. */
  stop(): Promise<void> {
    return this.loop.stop();
  }
}
