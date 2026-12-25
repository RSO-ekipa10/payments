/** A flag as the chart writes it: on, unless `change` says otherwise. */
export const flag = (change: object = {}) => ({
  state: "ENABLED",
  variants: { on: true, off: false },
  defaultVariant: "on",
  metadata: { kind: "ops", owner: "radov02" },
  ...change,
});

export const OFF = { defaultVariant: "off" };

/** Off for these organizations and on for the others. */
export const offFor = (...tenants: string[]) => ({ targeting: { if: [{ in: [{ var: "tenant" }, tenants] }, "off"] } });

/** The text of a flags file with both flags of the service; each argument changes one of them. */
export const flagsFile = (deposits: object = {}, withdrawals: object = {}): string =>
  JSON.stringify({ $schema: "https://flagd.dev/schema/v0/flags.json", flags: { deposits: flag(deposits), withdrawals: flag(withdrawals) } });
