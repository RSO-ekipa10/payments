import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createMoneyCounters } from "../../src/adapters/metrics/money-counters.js";
import { scraped } from "../support/metrics.js";

describe("createMoneyCounters", () => {
  it("counts refusals by flag, each from 0", async () => {
    const registry = new Registry();
    const counters = createMoneyCounters(registry);
    counters.refused("withdrawals");
    counters.refused("withdrawals");

    expect(await scraped(registry, "flag_refusals_total")).toEqual([
      { name: "flag_refusals_total", labels: { flag: "deposits" }, value: 0 },
      { name: "flag_refusals_total", labels: { flag: "withdrawals" }, value: 2 },
    ]);
  });
});
