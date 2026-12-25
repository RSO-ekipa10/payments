import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createMoneyCounters } from "../../src/adapters/metrics/money-counters.js";
import { scraped } from "../support/metrics.js";

/** What a scrape shows of a counter, by the value of its one label. */
async function shown(registry: Registry, name: string): Promise<Record<string, number>> {
  return Object.fromEntries((await scraped(registry, name)).map(({ labels, value }) => [Object.values(labels).join(), value]));
}

describe("createMoneyCounters", () => {
  it("shows every outcome from 0 on, so that a rate is never without its series", async () => {
    const registry = new Registry();
    createMoneyCounters(registry);

    expect(await shown(registry, "deposits_total")).toEqual({ started: 0, paid: 0, expired: 0, failed: 0 });
    expect(await shown(registry, "withdrawals_total")).toEqual({ requested: 0, rejected: 0, paid: 0, refunded: 0 });
    expect(await shown(registry, "credits_moved_total")).toEqual({ in: 0, out: 0 });
    expect(await shown(registry, "flag_refusals_total")).toEqual({ deposits: 0, withdrawals: 0 });
  });

  it("counts deposits, withdrawals and refusals apart, and the credits of paid ones only", async () => {
    const registry = new Registry();
    const counters = createMoneyCounters(registry);
    counters.deposit("started", 500);
    counters.deposit("paid", 500);
    counters.deposit("paid", 20);
    counters.withdrawal("requested", 70);
    counters.withdrawal("paid", 30);
    counters.withdrawal("refunded", 40);
    counters.refused("withdrawals");

    expect(await shown(registry, "deposits_total")).toMatchObject({ started: 1, paid: 2 });
    expect(await shown(registry, "withdrawals_total")).toMatchObject({ requested: 1, rejected: 0, paid: 1, refunded: 1 });
    expect(await shown(registry, "credits_moved_total")).toEqual({ in: 520, out: 30 });
    expect(await scraped(registry, "flag_refusals_total", { flag: "withdrawals" })).toEqual([expect.objectContaining({ value: 1 })]);
  });
});
