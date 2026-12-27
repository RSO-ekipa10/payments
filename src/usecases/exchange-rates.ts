import { areCurrent } from "../domain/exchange-rates.js";
import type { ExchangeRates } from "../domain/exchange-rates.js";
import { NotFound } from "./errors.js";
import type { Clock, ExchangeRateSource, Logger, Store } from "./ports.js";

export interface RefreshDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  source: ExchangeRateSource;
}

/** A source that is late with its next rates is asked again after this long, not at every look. */
const LATE_SOURCE_PAUSE_MS = 3_600_000;

/**
 * Asks the source for the day's rates, unless the stored ones are still the newest it has. False when nothing was asked.
 * No request waits for this, and when it fails the last rates stay. Two Pods may both ask; the second save changes nothing.
 */
export async function refreshExchangeRates({ store, clock, logger, source }: RefreshDeps): Promise<boolean> {
  const { exchangeRates } = store.repositories;
  const known = await exchangeRates.latest();
  if (known !== null && clock.now() < known.nextAt) return false;
  const rates = await source.latest();
  const soonest = new Date(clock.now().getTime() + LATE_SOURCE_PAUSE_MS);
  await exchangeRates.save({ ...rates, nextAt: rates.nextAt > soonest ? rates.nextAt : soonest });
  logger.info({ publishedAt: rates.publishedAt.toISOString() }, "Stored the exchange rates of the day");
  return true;
}

/** The last rates, for the wallet. None yet, or none for a week, is a 404: the page then shows euros alone. */
export async function getExchangeRates({ store, clock }: Pick<RefreshDeps, "store" | "clock">): Promise<ExchangeRates> {
  const rates = await store.repositories.exchangeRates.latest();
  if (rates === null || !areCurrent(rates, clock.now())) throw new NotFound("exchange_rates_unknown", "There are no current exchange rates");
  return rates;
}
