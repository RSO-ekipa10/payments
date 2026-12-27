// What an amount in credits (EUR cents) is about worth elsewhere. For the eye only: nothing is charged, debited or paid
// out by these rates, and no amount is ever stored in another currency.

/** The currencies the wallet shows next to the euro. */
export const SHOWN_CURRENCIES = ["USD", "GBP", "CHF"] as const;
export type ShownCurrency = (typeof SHOWN_CURRENCIES)[number];

export interface ExchangeRates {
  /** How much of each one euro buys. */
  rates: Readonly<Record<ShownCurrency, number>>;
  /** The day's rates as their source dates them. */
  publishedAt: Date;
  /** When the source promises the next ones; there is nothing new to ask for before. */
  nextAt: Date;
}

/** After this long without new ones the last rates are shown no more: an old figure is worse than none. */
export const RATES_MAX_AGE_MS = 7 * 24 * 3_600_000;

// Far outside what these three have ever been to the euro: a rate beyond it is a mistake of the source.
const LOWEST = 0.2;
const HIGHEST = 5;

export const isPlausibleRate = (rate: unknown): rate is number => typeof rate === "number" && rate >= LOWEST && rate <= HIGHEST;

export const areCurrent = (rates: ExchangeRates, now: Date): boolean => now.getTime() - rates.publishedAt.getTime() <= RATES_MAX_AGE_MS;
