import type { Logger } from "../usecases/ports.js";

/** "more": work is probably still waiting. "idle": nothing was left. "failed": the pass did not go through. */
export type PassResult = "more" | "idle" | "failed";

export interface PollingLoopOptions {
  /** Names the loop in its log lines. */
  name: string;
  logger: Logger;
  /** The pause after an idle pass. */
  pollMs: number;
  /** The longest pause after failures in a row. */
  maxBackoffMs: number;
  /** One pass; a throw counts as "failed" and is logged as an error. A long one asks `stopped` before each step. */
  pass: (stopped: () => boolean) => Promise<PassResult>;
  /** Runs after each pass, e.g. a purge; a throw is only logged as a warning. */
  afterPass?: () => Promise<unknown>;
}

/**
 * Calls `pass` until stop(): again at once after "more", after pollMs when idle, and after a pause that doubles with
 * each failure in a row up to maxBackoffMs, with jitter, so replicas do not retry in step. stop() cuts a pause short
 * and waits for the pass in progress. The relay and the background jobs each run one.
 */
export class PollingLoop {
  private failures = 0;
  private running: Promise<void> | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;

  constructor(private readonly options: PollingLoopOptions) {}

  start(): void {
    if (this.running !== null) return;
    this.stopped = false;
    this.running = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.running;
    this.running = null;
  }

  private async run(): Promise<void> {
    const { name, logger, pass, afterPass } = this.options;
    while (!this.stopped) {
      const result = await pass(() => this.stopped).catch((error: unknown): PassResult => {
        logger.error({ err: error, loop: name }, `A pass of the ${name} failed`);
        return "failed";
      });
      await afterPass?.().catch((error: unknown) => logger.warn({ err: error, loop: name }, `The ${name} could not clean up after a pass; it tries again later`));
      const delay = this.delayAfter(result);
      if (delay > 0 && !this.stopped) await this.pause(delay);
    }
  }

  private delayAfter(result: PassResult): number {
    if (result !== "failed") {
      this.failures = 0;
      return result === "more" ? 0 : this.options.pollMs;
    }
    this.failures += 1;
    const ceiling = Math.min(this.options.maxBackoffMs, this.options.pollMs * 2 ** Math.min(this.failures, 16));
    return Math.round(ceiling * (0.5 + Math.random() / 2));
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.wake?.(), ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }
}

/**
 * `work` at most once per `everyMs`, the first time at once or, with "later", that long from now; a call that fails
 * counts as well, so a database that is down is not asked again at every pass. Between two runs the answer is 0.
 */
export function atMostEvery(everyMs: number, nowMs: () => number, work: () => Promise<number>, first: "at once" | "later" = "at once"): () => Promise<number> {
  let lastMs = first === "later" ? nowMs() : null;
  return () => {
    const now = nowMs();
    if (lastMs !== null && now - lastMs < everyMs) return Promise.resolve(0);
    lastMs = now;
    return work();
  };
}
