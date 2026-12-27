import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExchangeRateClient } from "../../src/adapters/exchange-rates/exchange-rate-client.js";
import type { ExchangeRateClientSettings } from "../../src/adapters/exchange-rates/exchange-rate-client.js";
import { StubServer, refusingUrl } from "../support/stub-server.js";

const KEY = "rates_key_only_in_this_file";
const QUICK = { timeoutMs: 5000, attempts: 3, retryInitialMs: 1, retryMaxMs: 5 };

/** An answer as the service's documentation describes it. */
const ratesJson = (changes: Record<string, unknown> = {}) => ({
  result: "success",
  documentation: "https://www.exchangerate-api.com/docs",
  terms_of_use: "https://www.exchangerate-api.com/terms",
  time_last_update_unix: 1_793_491_201,
  time_last_update_utc: "Sun, 01 Nov 2026 00:00:01 +0000",
  time_next_update_unix: 1_793_577_601,
  time_next_update_utc: "Mon, 02 Nov 2026 00:00:01 +0000",
  base_code: "EUR",
  conversion_rates: { EUR: 1, AED: 4.31, CHF: 0.9318, GBP: 0.8731, USD: 1.1742 },
  ...changes,
});
const withRates = (changes: Record<string, unknown>) => ratesJson({ conversion_rates: { ...ratesJson().conversion_rates, ...changes } });

describe("ExchangeRateClient", () => {
  const service = new StubServer();
  beforeAll(() => service.start());
  afterAll(() => service.stop());

  const client = (settings: Partial<ExchangeRateClientSettings> = {}) => new ExchangeRateClient({ baseUrl: service.url, apiKey: KEY, ...QUICK, ...settings });
  const failureOf = (call: Promise<unknown>): Promise<Error> => call.then(() => expect.fail("the call should have failed"), (error: Error) => error);

  it("asks for the rates of the euro and keeps the three the wallet shows, with the source's dates", async () => {
    service.answer({ status: 200, json: ratesJson() });

    await expect(client().latest()).resolves.toEqual({
      rates: { USD: 1.1742, GBP: 0.8731, CHF: 0.9318 },
      publishedAt: new Date("2026-11-01T00:00:01.000Z"),
      nextAt: new Date("2026-11-02T00:00:01.000Z"),
    });
  });

  it("sends the key in the header only: the address is what logs and proxies keep", async () => {
    service.answer({ status: 200, json: ratesJson() });
    await client({ baseUrl: `${service.url}/` }).latest();

    expect(service.received).toHaveLength(1);
    expect(service.received[0]).toMatchObject({ method: "GET", path: "/v6/latest/EUR", body: "", headers: { authorization: `Bearer ${KEY}` } });
  });

  it.each([429, 500, 503])("tries a %i again and takes the answer that follows", async (status) => {
    service.answerInTurn({ status }, { status }, { status: 200, json: ratesJson() });

    await expect(client().latest()).resolves.toMatchObject({ rates: { USD: 1.1742 } });
    expect(service.received).toHaveLength(3);
  });

  it.each(["invalid-key", "inactive-account", "quota-reached"])("gives up at once on %s, whatever the status, and names it", async (reason) => {
    for (const status of [200, 403, 404]) {
      service.answer({ status, json: { result: "error", "error-type": reason } });

      expect((await failureOf(client().latest())).message).toBe(`The exchange rate service refused the call: ${reason}`);
      expect(service.received).toHaveLength(1);
    }
  });

  it.each([
    ["no JSON object", "not rates"],
    ["another base", ratesJson({ base_code: "USD" })],
    ["no rates", ratesJson({ conversion_rates: null })],
    ["a missing currency", withRates({ CHF: undefined })],
    ["a rate as text", withRates({ USD: "1.17" })],
    ["a zero", withRates({ USD: 0 })],
    ["a negative rate", withRates({ GBP: -0.87 })],
    ["a rate a hundred times too high", withRates({ USD: 117.42 })],
    ["no date", ratesJson({ time_last_update_unix: undefined })],
    ["a date beyond the calendar", ratesJson({ time_next_update_unix: 1e300 })],
  ])("refuses an answer with %s", async (_what, json) => {
    service.answer({ status: 200, json });

    await failureOf(client().latest());
    expect(service.received).toHaveLength(1);
  });

  it("refuses an answer far longer than all the currencies there are", async () => {
    service.answer({ status: 200, json: ratesJson({ padding: "x".repeat(70_000) }) });
    expect((await failureOf(client().latest())).message).toContain("too long");
  });

  it("does not follow a redirect with the key in its hand", async () => {
    const elsewhere = new StubServer();
    await elsewhere.start();
    try {
      elsewhere.answer({ status: 200, json: ratesJson() });
      service.answer({ status: 302, headers: { location: `${elsewhere.url}/v6/latest/EUR` } });

      await failureOf(client().latest());
      expect(elsewhere.received).toHaveLength(0);
    } finally {
      await elsewhere.stop();
    }
  });

  it("gives up on a server that hangs, and on one that is not there", async () => {
    service.answer(() => null);
    await failureOf(client({ timeoutMs: 30, attempts: 2 }).latest());
    expect(service.received).toHaveLength(2);

    await failureOf(client({ baseUrl: await refusingUrl() }).latest());
  });

  it("stops asking while the service is down, and never shows the key in an error", async () => {
    service.answer({ status: 500 });
    const rates = client({ breakerAfter: 5, breakerOpenMs: 60_000 });
    const errors = [await failureOf(rates.latest()), await failureOf(rates.latest()), await failureOf(rates.latest())];

    expect(service.received).toHaveLength(5);
    for (const error of errors) expect(`${error.message} ${error.stack}`).not.toContain(KEY);
  });
});
