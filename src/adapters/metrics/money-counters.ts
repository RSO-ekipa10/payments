import { Counter } from "prom-client";
import type { Registry } from "prom-client";
import { FLAG_DEFAULTS } from "../../usecases/flags.js";
import type { FlagName } from "../../usecases/flags.js";
import type { DepositOutcome, MoneyCounters, WithdrawalOutcome } from "../../usecases/ports.js";

/**
 * The service's own counters, beside the request metrics on the same registry. Every label value starts at 0, so a rate
 * is defined before the first time. None has the tenant: the request metrics have it, and here it would only multiply
 * the series.
 */
export function createMoneyCounters(registry: Registry): MoneyCounters {
  /** A counter with one label, whose values are all known. */
  const counter = <Value extends string>(name: string, help: string, label: string, values: readonly Value[]) => {
    const made = new Counter({ name, help, labelNames: [label], registers: [registry] });
    const count = (value: Value, by = 1): void => made.labels(value).inc(by);
    for (const value of values) count(value, 0);
    return count;
  };
  const deposits = counter<DepositOutcome>("deposits_total", "Deposits by what became of them.", "outcome", ["started", "paid", "expired", "failed"]);
  const withdrawals = counter<WithdrawalOutcome>("withdrawals_total", "Withdrawals by what became of them.", "outcome", ["requested", "rejected", "paid", "refunded"]);
  const credits = counter("credits_moved_total", "Credits (EUR cents) that paid deposits brought in and paid withdrawals took out.", "direction", ["in", "out"]);
  const refusals = counter("flag_refusals_total", "Requests refused because a feature flag was off, by flag.", "flag", Object.keys(FLAG_DEFAULTS) as FlagName[]);

  return {
    deposit: (outcome, amount) => {
      deposits(outcome);
      if (outcome === "paid") credits("in", amount);
    },
    withdrawal: (outcome, amount) => {
      withdrawals(outcome);
      if (outcome === "paid") credits("out", amount);
    },
    refused: (flag) => refusals(flag),
  };
}
