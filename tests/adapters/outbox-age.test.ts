import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { registerOutboxAge } from "../../src/adapters/metrics/outbox-age.js";
import { TestClock } from "../support/harness.js";
import { scraped } from "../support/metrics.js";

const NAME = "outbox_oldest_event_age_seconds";

function gauge(oldestWaiting: () => Promise<Date | null>) {
  const [registry, clock] = [new Registry(), new TestClock()];
  registerOutboxAge(registry, { outbox: { oldestWaiting }, clock, limitMs: 30 });
  const read = async () => (await scraped(registry, NAME)).map(({ value }) => value);
  return { registry, clock, read };
}

describe("registerOutboxAge", () => {
  it("is the age of the oldest event at the moment of the scrape, and 0 when none waits", async () => {
    let oldest: Date | null = null;
    const { clock, read } = gauge(() => Promise.resolve(oldest));
    expect(await read()).toEqual([0]);

    oldest = clock.now();
    clock.advanceMs(1500);
    expect(await read()).toEqual([1.5]);
    clock.advanceMs(60_000);
    expect(await read()).toEqual([61.5]);

    oldest = null;
    expect(await read()).toEqual([0]);
  });

  it("is never negative when another replica's clock is ahead", async () => {
    const { read } = gauge(() => Promise.resolve(new Date("2027-01-01T00:00:00.000Z")));
    expect(await read()).toEqual([0]);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("the database is down"))],
    ["does not answer", () => new Promise<Date>(() => undefined)],
  ])("is missing while the database %s, with the other metrics still there, and comes back", async (_case, broken) => {
    let ask: () => Promise<Date | null> = () => Promise.resolve(null);
    const { registry, read } = gauge(() => ask());
    expect(await read()).toEqual([0]);

    ask = broken;
    expect(await read()).toEqual([]);
    expect(await registry.metrics()).toContain(`# TYPE ${NAME} gauge`);

    ask = () => Promise.resolve(null);
    expect(await read()).toEqual([0]);
  });
});
