import { Gauge } from "prom-client";
import type { Registry } from "prom-client";
import type { Clock, OutboxRepository } from "../../usecases/ports.js";

export interface OutboxAgeOptions {
  outbox: Pick<OutboxRepository, "oldestWaiting">;
  clock: Clock;
  /** A scrape waits this long for the database; a second when not given. */
  limitMs?: number;
}

/** The result, or undefined when there is none within `ms`. */
async function within<T>(ms: number, result: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([result, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How far the publishing of events is behind. The database is asked at every scrape, so the age also grows while the
 * relay itself hangs. When the database does not answer, the series is missing from that scrape: the other metrics are
 * needed most just then, so they neither wait for it nor fail with it.
 */
export function registerOutboxAge(registry: Registry, { outbox, clock, limitMs = 1000 }: OutboxAgeOptions): void {
  new Gauge({
    name: "outbox_oldest_event_age_seconds",
    help: "Seconds the oldest unpublished event has waited in the outbox; 0 when none waits.",
    registers: [registry],
    async collect() {
      const oldest = await within(limitMs, outbox.oldestWaiting());
      if (oldest === undefined) this.remove();
      else this.set(oldest === null ? 0 : Math.max(0, clock.now().getTime() - oldest.getTime()) / 1000);
    },
  });
}
