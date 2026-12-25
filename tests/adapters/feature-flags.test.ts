import { rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFeatureFlags } from "../../src/adapters/flags/feature-flags.js";
import type { FeatureFlagsOptions, StartedFlags } from "../../src/adapters/flags/feature-flags.js";
import { FlagFileProvider } from "../../src/adapters/flags/flag-file-provider.js";
import { FLAG_DEFAULTS } from "../../src/usecases/flags.js";
import type { FlagName } from "../../src/usecases/flags.js";
import { eventually } from "../support/eventually.js";
import { OFF, flag, flagsFile, offFor } from "../support/flags.js";
import { RecordingLogger, TENANT_A, TENANT_B } from "../support/harness.js";
import { mountedDirectory } from "../support/mounted-directory.js";

const HOUR = 3_600_000;
const inA = { tenantId: TENANT_A, userId: "user-1" };
const inB = { tenantId: TENANT_B, userId: "user-1" };

describe("the flags of a mounted file", () => {
  let mounted: Awaited<ReturnType<typeof mountedDirectory>>;
  let flags: StartedFlags<FlagName> | null = null;
  let logger: RecordingLogger;

  beforeEach(async () => {
    mounted = await mountedDirectory();
    logger = new RecordingLogger();
  });
  afterEach(async () => {
    await flags?.stop();
    flags = null;
    await rm(mounted.dir, { recursive: true, force: true });
  });

  /** Starts on flags.json, which the watch alone reads again unless `options` say otherwise. */
  async function start(options: Partial<FeatureFlagsOptions<FlagName>> = {}) {
    flags = await startFeatureFlags({ path: join(mounted.dir, "flags.json"), pollMs: HOUR, debounceMs: 5, logger, defaults: FLAG_DEFAULTS, ...options });
    return flags;
  }
  const update = (text: string) => mounted.swap({ "flags.json": text });
  const warnings = () => logger.lines.filter(({ level }) => level === "warn");
  const changes = () => logger.lines.filter(({ message }) => message === "A feature flag changed").map(({ fields }) => fields);

  it("decides each flag by itself, for everybody", async () => {
    await update(flagsFile(OFF));
    const { isOn } = await start();

    await expect(isOn("deposits", inA)).resolves.toBe(false);
    await expect(isOn("withdrawals", inA)).resolves.toBe(true);
    expect(logger.lines).toEqual([
      { level: "info", message: "Read the feature flags", fields: { flags: { deposits: { state: "ENABLED", defaultVariant: "off" }, withdrawals: { state: "ENABLED", defaultVariant: "on" } } } },
    ]);
  });

  it("can be off for one organization alone, or on for one alone", async () => {
    await update(flagsFile(offFor(TENANT_A), { ...OFF, targeting: { if: [{ in: [{ var: "tenant" }, [TENANT_A]] }, "on"] } }));
    const { isOn } = await start();

    await expect(isOn("deposits", inA)).resolves.toBe(false);
    await expect(isOn("deposits", inB)).resolves.toBe(true);
    await expect(isOn("withdrawals", inA)).resolves.toBe(true);
    await expect(isOn("withdrawals", inB)).resolves.toBe(false);
  });

  it("knows the user as the targeting key", async () => {
    await update(flagsFile({ targeting: { if: [{ "===": [{ var: "targetingKey" }, "user-2"] }, "off"] } }));
    const { isOn } = await start();

    await expect(isOn("deposits", inA)).resolves.toBe(true);
    await expect(isOn("deposits", { ...inA, userId: "user-2" })).resolves.toBe(false);
  });

  it("follows an update of the mounted ConfigMap, with one line that says what was and what is", async () => {
    await update(flagsFile());
    const { isOn } = await start();

    await update(flagsFile(OFF, offFor(TENANT_B)));
    await eventually(() => changes().length === 2);
    await expect(isOn("deposits", inA)).resolves.toBe(false);
    await expect(isOn("withdrawals", inB)).resolves.toBe(false);
    expect(changes()).toEqual([
      { flag: "deposits", from: { state: "ENABLED", defaultVariant: "on" }, to: { state: "ENABLED", defaultVariant: "off" } },
      { flag: "withdrawals", from: { state: "ENABLED", defaultVariant: "on" }, to: { state: "ENABLED", defaultVariant: "on", ...offFor(TENANT_B) } },
    ]);

    await update(flagsFile({}, offFor(TENANT_B)));
    await eventually(() => changes().length === 3);
    await expect(isOn("deposits", inA)).resolves.toBe(true);
    expect(changes().at(-1)).toMatchObject({ flag: "deposits", from: { defaultVariant: "off" }, to: { defaultVariant: "on" } });
  });

  it.each([
    ["is no JSON", "{oops"],
    ["is empty", ""],
    ["is another JSON", "{}"],
    ["has no flags", '{"flags": {}}'],
    ["lacks one the service asks for", JSON.stringify({ flags: { withdrawals: flag() } })],
    ["has a flag without variants", flagsFile({ variants: undefined })],
    ["has variants that are no booleans", flagsFile({ variants: { on: "true", off: "false" } })],
    ["defaults to a variant that is not there", flagsFile({ defaultVariant: "of" })],
    ["has a rule nobody knows", flagsFile({ targeting: { unless: [true, "off"] } })],
    ["has a rule without its list", flagsFile({ targeting: { if: [{ in: [{ var: "tenant" }] }, "off"] } })],
  ])("keeps the last valid flags when the file %s, and says so once", async (_case, broken) => {
    await update(flagsFile(OFF, offFor(TENANT_A)));
    const { isOn } = await start({ pollMs: 5 });

    await update(broken);
    await eventually(() => warnings().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));

    await expect(isOn("deposits", inB)).resolves.toBe(false);
    await expect(isOn("withdrawals", inA)).resolves.toBe(false);
    expect(warnings()).toEqual([{ level: "warn", message: "The feature flags are not valid; the last valid ones stay", fields: { problem: expect.stringMatching(/^[^\n]{10,400}$/) } }]);
    expect(changes()).toEqual([]);
  });

  it("keeps the last valid flags when the file goes, and takes the next one", async () => {
    await update(flagsFile(OFF));
    const { isOn } = await start();

    await unlink(join(mounted.dir, "flags.json"));
    await eventually(() => warnings().length === 1);
    await expect(isOn("deposits", inA)).resolves.toBe(false);

    await update(flagsFile());
    await eventually(() => changes().length === 1);
    await expect(isOn("deposits", inA)).resolves.toBe(true);
    expect(warnings()).toEqual([{ level: "warn", message: "The feature flags are not valid; the last valid ones stay", fields: { problem: "There is no file" } }]);
  });

  it.each([
    ["missing", null],
    ["broken", "{oops"],
  ])("counts the defaults while the file is %s at start, and finds the file once it is right", async (_case, text) => {
    if (text !== null) await update(text);
    const { isOn } = await start({ defaults: { deposits: true, withdrawals: false } });
    await expect(isOn("deposits", inA)).resolves.toBe(true);
    await expect(isOn("withdrawals", inA)).resolves.toBe(false);
    expect(logger.lines).toEqual([expect.objectContaining({ level: "warn", message: "There are no valid feature flags; their defaults count" })]);

    await update(flagsFile(OFF));
    await eventually(() => logger.lines.length === 2);
    await expect(isOn("deposits", inA)).resolves.toBe(false);
    await expect(isOn("withdrawals", inA)).resolves.toBe(true);
  });

  it("counts the defaults in silence without a directory to look into", async () => {
    const { isOn } = await start({ path: null });
    await expect(isOn("deposits", inA)).resolves.toBe(true);
    expect(logger.lines).toEqual([]);
  });

  it("counts the default, and warns, where a rule names a variant that is not there", async () => {
    await update(flagsFile({ ...OFF, targeting: { if: [{ in: [{ var: "tenant" }, [TENANT_A]] }, "of"] } }));
    const { isOn } = await start();

    await expect(isOn("deposits", inB)).resolves.toBe(false);
    await expect(isOn("deposits", inA)).resolves.toBe(true);
    expect(warnings()).toEqual([
      { level: "warn", message: "A feature flag cannot be decided; its default counts", fields: { flag: "deposits", tenantId: TENANT_A, problem: "Variant 'of' not found in flag with key 'deposits'" } },
    ]);
  });

  it("does not read the file any more once it is stopped", async () => {
    await update(flagsFile());
    await (await start({ pollMs: 5 })).stop();
    const lines = logger.lines.length;

    await update(flagsFile(OFF));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(logger.lines).toHaveLength(lines);
  });
});

describe("FlagFileProvider", () => {
  it("decides text, number and object flags as well", async () => {
    const { dir, swap } = await mountedDirectory();
    const variants = (one: unknown) => ({ state: "ENABLED", variants: { one }, defaultVariant: "one" });
    await swap({ "flags.json": JSON.stringify({ flags: { colour: variants("blue"), limit: variants(5), shape: variants({ sides: 4 }) } }) });
    const provider = new FlagFileProvider({ path: join(dir, "flags.json"), pollMs: HOUR, logger: new RecordingLogger(), flags: [] });
    await provider.initialize();

    await expect(provider.resolveStringEvaluation("colour", "red", {})).resolves.toMatchObject({ value: "blue", reason: "STATIC" });
    await expect(provider.resolveNumberEvaluation("limit", 1, {})).resolves.toMatchObject({ value: 5 });
    await expect(provider.resolveObjectEvaluation("shape", {}, {})).resolves.toMatchObject({ value: { sides: 4 } });
    await expect(provider.resolveNumberEvaluation("colour", 1, {})).resolves.toMatchObject({ value: 1, errorCode: "TYPE_MISMATCH" });

    await provider.onClose();
    await rm(dir, { recursive: true });
  });
});
