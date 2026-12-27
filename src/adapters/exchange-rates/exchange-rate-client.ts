import { SHOWN_CURRENCIES, isPlausibleRate } from "../../domain/exchange-rates.js";
import type { ExchangeRates, ShownCurrency } from "../../domain/exchange-rates.js";
import type { ExchangeRateSource } from "../../usecases/ports.js";
import { FailedCall, isObject, parseJson, resiliencePolicy, unexpectedStatus } from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";

export interface ExchangeRateClientSettings extends ResilienceSettings {
  /** e.g. https://v6.exchangerate-api.com */
  baseUrl: string;
  /** It leaves only in the Authorization header: the service also takes it in the path, where logs and traces would keep it. */
  apiKey: string;
}

// About 160 currencies are 4 kB. Whatever is much longer is not the answer.
const LONGEST_ANSWER = 64 * 1024;

const refused = (message: string): FailedCall => new FailedCall(message, false);

/** Unix seconds as a date; the service sends whole ones. */
function dateOf(seconds: unknown): Date {
  const date = typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000) : null;
  if (date === null || Number.isNaN(date.getTime())) throw refused("The exchange rates have no date");
  return date;
}

function toRates(body: unknown): ExchangeRates {
  if (!isObject(body)) throw refused("The answer holds no exchange rates");
  if (body["result"] !== "success") {
    // unsupported-code, malformed-request, invalid-key, inactive-account, quota-reached: none passes by asking again.
    const reason = typeof body["error-type"] === "string" ? body["error-type"].slice(0, 40) : "no reason given";
    throw refused(`The exchange rate service refused the call: ${reason}`);
  }
  const { base_code: base, conversion_rates: all } = body;
  if (base !== "EUR" || !isObject(all)) throw refused("The exchange rates are not for the euro");
  const rates = {} as Record<ShownCurrency, number>;
  for (const currency of SHOWN_CURRENCIES) {
    const rate = all[currency];
    if (!isPlausibleRate(rate)) throw refused(`The exchange rate of ${currency} cannot be right`);
    rates[currency] = rate;
  }
  return { rates, publishedAt: dateOf(body["time_last_update_unix"]), nextAt: dateOf(body["time_next_update_unix"]) };
}

/** ExchangeRate-API, one call: everything for one euro. */
export class ExchangeRateClient implements ExchangeRateSource {
  private readonly url: string;
  private readonly policy;

  constructor(private readonly settings: ExchangeRateClientSettings) {
    this.url = `${settings.baseUrl.replace(/\/+$/, "")}/v6/latest/EUR`;
    this.policy = resiliencePolicy(settings);
  }

  async latest(): Promise<ExchangeRates> {
    const headers = { authorization: `Bearer ${this.settings.apiKey}`, accept: "application/json" };
    const text = await this.policy.execute(async ({ signal }) => {
      // No redirect: the key belongs to this one host.
      const response = await (this.settings.fetch ?? fetch)(this.url, { headers, redirect: "error", signal });
      if (response.status === 429 || response.status >= 500) throw await unexpectedStatus(response);
      return await response.text();
    });
    if (text.length > LONGEST_ANSWER) throw refused("The answer is too long for exchange rates");
    return toRates(parseJson(text));
  }
}
