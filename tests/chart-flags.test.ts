import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Ajv } from "ajv";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { startFeatureFlags } from "../src/adapters/flags/feature-flags.js";
import { FLAGS_FILE_NAME, RUNTIME_CONFIG_FILE_NAME } from "../src/config.js";
import { FLAG_DEFAULTS } from "../src/usecases/flags.js";
import { OFF, offFor } from "./support/flags.js";
import { RecordingLogger, TENANT_A, TENANT_B } from "./support/harness.js";
import { mountedDirectory } from "./support/mounted-directory.js";

// The feature flags of the chart: which values its schema takes, and that the service takes the file made from them.

type Flag = Record<string, unknown> & { metadata: Record<string, unknown> };
interface Values {
  flags: Record<string, Flag>;
}

const chart = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");
const values = parse(chart("values.yaml")) as Values;
// Ajv knows draft-07 by its http address only.
const { $schema: _draft, ...schema } = JSON.parse(chart("values.schema.json")) as Record<string, unknown>;
const validate = new Ajv({ strict: false }).compile(schema);

/** The values with one flag changed, as an override would merge into them; undefined takes a key away. */
const changed = (change: Record<string, unknown>, metadata: Record<string, unknown> = {}, name = "deposits"): Values => {
  const flag = values.flags[name] ?? { metadata: {} };
  return JSON.parse(JSON.stringify({ ...values, flags: { ...values.flags, [name]: { ...flag, ...change, metadata: { ...flag.metadata, ...metadata } } } })) as Values;
};

describe("the flags in the chart's values", () => {
  it("are those the service asks for, on as in the code, with a kind and an owner", () => {
    expect(validate(values), JSON.stringify(validate.errors)).toBe(true);
    expect(Object.fromEntries(Object.entries(values.flags).map(([name, { defaultVariant }]) => [name, defaultVariant === "on"]))).toEqual(FLAG_DEFAULTS);
  });

  it("read the same in Helm's YAML, where on and off without quotes are true and false", () => {
    expect(parse(chart("values.yaml"), { version: "1.1" })).toEqual(values);
  });

  it.each<[string, Values]>([
    ["one off for everybody", changed(OFF)],
    ["one off for one organization", changed(offFor(TENANT_A))],
    ["one on for one organization alone", changed({ ...OFF, targeting: { if: [{ in: [{ var: "tenant" }, [TENANT_A]] }, "on"] } })],
    ["one off for a user", changed({ targeting: { if: [{ in: [{ var: "targetingKey" }, [TENANT_A]] }, "off", "on"] } })],
    ["a release flag with its last day", changed({}, { kind: "release", expires: "2027-03-31" })],
  ])("may have %s", (_case, given) => {
    expect(validate(given), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each<[string, Values]>([
    ["a flag the service does not know", changed({}, {}, "deposit")],
    ["no withdrawals", { ...values, flags: { deposits: values.flags["deposits"] as Flag } }],
    ["no kind", changed({}, { kind: undefined })],
    ["an unknown kind", changed({}, { kind: "test" })],
    ["no owner", changed({}, { owner: undefined })],
    ["a release flag without a date", changed({}, { kind: "release" })],
    ["an experiment without a date", changed({}, { kind: "experiment" })],
    ["a date that is none", changed({}, { kind: "release", expires: "soon" })],
    ["off without quotes", changed({ defaultVariant: false })],
    ["a variant that is not there", changed({ defaultVariant: "of" })],
    ["DISABLED, which would be on", changed({ state: "DISABLED" })],
    ["an off that is on", changed({ variants: { on: true, off: true } })],
    ["a rule that leads nowhere", changed({ targeting: { if: [{ in: [{ var: "tenant" }, [TENANT_A]] }, "of"] } })],
    ["a rule about something the service does not say", changed({ targeting: { if: [{ in: [{ var: "organization" }, [TENANT_A]] }, "off"] } })],
    ["an id in capitals, which matches nobody", changed(offFor(TENANT_A.toUpperCase()))],
    ["an empty list", changed(offFor())],
  ])("may not have %s", (_case, given) => {
    expect(validate(given)).toBe(false);
  });
});

describe("the mounted file", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it("holds the values under the names the service reads, beside the runtime keys", () => {
    const template = chart("templates/runtime-configmap.yaml");
    expect([...template.matchAll(/^ {2}(\S+): \|$/gm)].map((match) => match[1])).toEqual([RUNTIME_CONFIG_FILE_NAME, FLAGS_FILE_NAME]);
    expect(template).toContain('{{- dict "$schema" "https://flagd.dev/schema/v0/flags.json" "flags" .Values.flags | toPrettyJson | nindent 4 }}');
  });

  it("has a twin for the local run, with the same flags", () => {
    const local = JSON.parse(readFileSync(new URL(`../local-runtime/${FLAGS_FILE_NAME}`, import.meta.url), "utf8")) as Values;
    expect(local.flags).toEqual(values.flags);
  });

  it("switches one flag off for the organization named in the values", async () => {
    const mounted = await mountedDirectory();
    const { flags } = changed(offFor(TENANT_A));
    await mounted.swap({ [FLAGS_FILE_NAME]: JSON.stringify({ $schema: "https://flagd.dev/schema/v0/flags.json", flags }) });
    const logger = new RecordingLogger();
    const { isOn, stop } = await startFeatureFlags({ path: join(mounted.dir, FLAGS_FILE_NAME), pollMs: 3_600_000, logger, defaults: FLAG_DEFAULTS });
    cleanups.push(stop, () => rm(mounted.dir, { recursive: true, force: true }));

    expect(logger.lines.map(({ message }) => message)).toEqual(["Read the feature flags"]);
    await expect(isOn("deposits", { tenantId: TENANT_A, userId: "user-1" })).resolves.toBe(false);
    await expect(isOn("deposits", { tenantId: TENANT_B, userId: "user-1" })).resolves.toBe(true);
    await expect(isOn("withdrawals", { tenantId: TENANT_A, userId: "user-1" })).resolves.toBe(true);
  });
});
