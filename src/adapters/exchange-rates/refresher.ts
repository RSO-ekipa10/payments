import type { RefreshDeps } from "../../usecases/exchange-rates.js";
import { refreshExchangeRates } from "../../usecases/exchange-rates.js";
import { PollingLoop } from "../polling-loop.js";
import type { PassResult } from "../polling-loop.js";

const MINUTE_MS = 60_000;

export interface RefresherOptions extends RefreshDeps {
  /** The pause between two looks at the stored rates. Ten minutes when not given. */
  pollMs?: number;
  /** The longest pause after failures in a row. Twelve hours when not given. */
  maxBackoffMs?: number;
}

/**
 * Keeps the exchange rates of the day. The source changes them once a day and allows 1,500 calls a month. Most looks end at
 * the stored ones, so it is asked about once a day for all Pods, and while it fails the pause grows to half a day.
 */
export class ExchangeRateRefresher {
  private readonly loop: PollingLoop;

  constructor(private readonly options: RefresherOptions) {
    const { logger, pollMs = 10 * MINUTE_MS, maxBackoffMs = 12 * 60 * MINUTE_MS } = options;
    this.loop = new PollingLoop({ name: "exchange rates", logger, pollMs, maxBackoffMs, pass: () => this.pass() });
  }

  start(): void {
    this.loop.start();
  }

  async stop(): Promise<void> {
    await this.loop.stop();
  }

  // A warning, not the loop's error: the wallet goes on with the last rates, and without them with euros alone.
  private async pass(): Promise<PassResult> {
    try {
      await refreshExchangeRates(this.options);
      return "idle";
    } catch (error) {
      this.options.logger.warn({ err: error }, "The exchange rates could not be refreshed; the last ones stay");
      return "failed";
    }
  }
}
