import { describe, expect, it } from "vitest";
import { ExchangeRateRefresher } from "../../src/adapters/exchange-rates/refresher.js";
import type { ExchangeRates } from "../../src/domain/exchange-rates.js";
import { getExchangeRates, refreshExchangeRates } from "../../src/usecases/exchange-rates.js";
import { eventually } from "../support/eventually.js";
import { createCore } from "../support/harness.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A source with new rates at every midnight, counted, that can be down. */
function setup() {
  const core = createCore();
  const source = {
    asked: 0,
    down: false,
    late: false,
    wrong: {} as Partial<ExchangeRates>,
    latest(): Promise<ExchangeRates> {
      source.asked += 1;
      if (source.down) return Promise.reject(new Error("the source is down"));
      const midnight = new Date(Math.floor(core.clock.now().getTime() / DAY) * DAY - (source.late ? DAY : 0));
      return Promise.resolve({ rates: { USD: 1 + source.asked / 100, GBP: 0.87, CHF: 0.93 }, publishedAt: midnight, nextAt: new Date(midnight.getTime() + DAY), ...source.wrong });
    },
  };
  const deps = { store: core.store, clock: core.clock, logger: core.logger, source };
  return { ...core, source, deps };
}

describe("refreshExchangeRates", () => {
  it("stores the rates of the day and asks for the next ones only once they are due", async () => {
    const { deps, clock, source } = setup();

    await expect(refreshExchangeRates(deps)).resolves.toBe(true);
    clock.advanceMs(13 * HOUR);
    await expect(refreshExchangeRates(deps)).resolves.toBe(false);
    expect(source.asked).toBe(1);

    clock.advanceMs(HOUR);
    await expect(refreshExchangeRates(deps)).resolves.toBe(true);
    await expect(getExchangeRates(deps)).resolves.toMatchObject({ rates: { USD: 1.02 }, publishedAt: new Date("2026-11-02T00:00:00.000Z") });
  });

  it("asks a source that is late once an hour, not at every look", async () => {
    const { deps, clock, source } = setup();
    source.late = true;

    for (let look = 0; look < 18; look += 1) {
      await refreshExchangeRates(deps);
      clock.advanceMs(10 * 60_000);
    }
    expect(source.asked).toBe(3);
  });

  it("does not believe a source that promises its next rates in years, and asks again after two days", async () => {
    const { deps, clock, source } = setup();
    source.wrong = { nextAt: new Date("+058000-01-01T00:00:00.000Z") };
    await refreshExchangeRates(deps);
    source.wrong = {};

    clock.advanceMs(2 * DAY - 1);
    await expect(refreshExchangeRates(deps)).resolves.toBe(false);
    clock.advanceMs(1);
    await expect(refreshExchangeRates(deps)).resolves.toBe(true);
    await expect(getExchangeRates(deps)).resolves.toMatchObject({ rates: { USD: 1.02 } });
  });

  it("refuses rates from the future, and takes the correct ones that follow", async () => {
    const { deps, clock, source, store } = setup();
    source.wrong = { publishedAt: new Date(clock.now().getTime() + HOUR + 1) };
    await expect(refreshExchangeRates(deps)).rejects.toThrow("dated in the future");
    expect(store.snapshot().exchangeRates).toBeNull();

    source.wrong = {};
    await expect(refreshExchangeRates(deps)).resolves.toBe(true);
    await expect(getExchangeRates(deps)).resolves.toMatchObject({ rates: { USD: 1.02 } });
  });

  it("keeps the newer rates when the source answers with older ones, and still asks once an hour", async () => {
    const { deps, clock, source, logger } = setup();
    await refreshExchangeRates(deps);
    clock.advanceMs(DAY);
    source.wrong = { publishedAt: new Date("2026-10-30T00:00:00.000Z"), nextAt: new Date("2026-10-31T00:00:00.000Z") };

    for (let look = 0; look < 18; look += 1) {
      await refreshExchangeRates(deps);
      clock.advanceMs(10 * 60_000);
    }
    expect(source.asked).toBe(1 + 3);
    await expect(getExchangeRates(deps)).resolves.toMatchObject({ rates: { USD: 1.01 } });
    expect(logger.lines.filter(({ message }) => message === "Stored the exchange rates of the day")).toHaveLength(1);
  });

  it("keeps the last rates when the source fails", async () => {
    const { deps, clock, source } = setup();
    await refreshExchangeRates(deps);
    clock.advanceMs(DAY);
    source.down = true;

    await expect(refreshExchangeRates(deps)).rejects.toThrow("the source is down");
    await expect(getExchangeRates(deps)).resolves.toMatchObject({ rates: { USD: 1.01 } });
  });
});

describe("getExchangeRates", () => {
  it("knows none before the first ones, and none once the last are over a week old", async () => {
    const { deps, clock } = setup();
    await expect(getExchangeRates(deps)).rejects.toMatchObject({ kind: "not_found", code: "exchange_rates_unknown" });

    await refreshExchangeRates(deps);
    clock.advanceMs(7 * DAY - 10 * HOUR);
    await expect(getExchangeRates(deps)).resolves.toMatchObject({ rates: { CHF: 0.93 } });
    clock.advanceMs(1);
    await expect(getExchangeRates(deps)).rejects.toMatchObject({ code: "exchange_rates_unknown" });
  });
});

describe("ExchangeRateRefresher", () => {
  it("goes on after a failure, which is a warning and no error", async () => {
    const { deps, source, logger, store } = setup();
    source.down = true;
    const refresher = new ExchangeRateRefresher({ ...deps, pollMs: 1, maxBackoffMs: 5 });

    refresher.start();
    await eventually(() => source.asked >= 2);
    source.down = false;
    await eventually(() => store.snapshot().exchangeRates !== null);
    await refresher.stop();

    expect(logger.lines.filter((line) => line.level === "warn").length).toBeGreaterThanOrEqual(2);
    expect(logger.lines.filter((line) => line.level === "error")).toEqual([]);
  });

  it("stops at once in the middle of its long pause", async () => {
    const { deps, source } = setup();
    const refresher = new ExchangeRateRefresher(deps);
    refresher.start();
    await eventually(() => source.asked === 1);
    await refresher.stop();
    expect(source.asked).toBe(1);
  });
});
