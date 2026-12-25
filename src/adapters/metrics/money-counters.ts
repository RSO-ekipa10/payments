import { Counter } from "prom-client";
import type { Registry } from "prom-client";
import { FLAG_DEFAULTS } from "../../usecases/flags.js";
import type { FlagName } from "../../usecases/flags.js";
import type { MoneyCounters } from "../../usecases/ports.js";

/**
 * The service's own counters, beside the request metrics on the same registry. Every label value starts at 0, so a rate
 * is defined before the first time.
 */
export function createMoneyCounters(registry: Registry): MoneyCounters {
  const refusals = new Counter({
    name: "flag_refusals_total",
    help: "Requests refused because a feature flag was off, by flag.",
    labelNames: ["flag"],
    registers: [registry],
  });
  for (const flag of Object.keys(FLAG_DEFAULTS) as FlagName[]) refusals.inc({ flag }, 0);

  return {
    refused: (flag) => refusals.inc({ flag }),
  };
}
