import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RuntimeConfig, parseRuntimeConfig } from "../../src/adapters/config/runtime-config.js";
import type { RuntimeConfigOptions } from "../../src/adapters/config/runtime-config.js";
import { LOG_LEVELS } from "../../src/config.js";
import { eventually } from "../support/eventually.js";
import { RecordingLogger } from "../support/harness.js";

const STARTUP = { forcePayoutFailure: false, logLevel: "info" };

describe("parseRuntimeConfig", () => {
  it("reads the flag as a boolean or as the text true or false, and a known log level", () => {
    expect(parseRuntimeConfig('{"FORCE_PAYOUT_FAILURE": true, "LOG_LEVEL": "debug"}', LOG_LEVELS)).toEqual({ values: { forcePayoutFailure: true, logLevel: "debug" }, problems: [], invalidKeys: [] });
    expect(parseRuntimeConfig('{"FORCE_PAYOUT_FAILURE": "false"}', LOG_LEVELS).values).toEqual({ forcePayoutFailure: false });
  });

  it("ignores keys it does not know and names them, so that a misspelt one is noticed", () => {
    expect(parseRuntimeConfig('{"LOGLEVEL": "debug", "LOG_LEVEL": "warn"}', LOG_LEVELS)).toEqual({ values: { logLevel: "warn" }, problems: ["LOGLEVEL is no runtime key"], invalidKeys: [] });
  });

  it("names each wrong value by key, and a file that is no JSON object as wrong in every key", () => {
    expect(parseRuntimeConfig('{"FORCE_PAYOUT_FAILURE": "yes", "LOG_LEVEL": "loud"}', LOG_LEVELS)).toEqual({
      values: {},
      problems: ["FORCE_PAYOUT_FAILURE must be true or false", `LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`],
      invalidKeys: ["forcePayoutFailure", "logLevel"],
    });
    for (const text of ["{oops", "[true]", "null", '"text"']) {
      expect(parseRuntimeConfig(text, LOG_LEVELS).invalidKeys, text).toEqual(["forcePayoutFailure", "logLevel"]);
    }
  });
});

describe("RuntimeConfig", () => {
  let dir: string;
  let file: string;
  let config: RuntimeConfig | null = null;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "payments-runtime-"));
    file = join(dir, "runtime.json");
  });
  afterEach(async () => {
    config?.stop();
    config = null;
    await rm(dir, { recursive: true, force: true });
  });

  /** A watcher of `file` that only reads when told to (the poll is an hour). */
  function watcher(options: Partial<RuntimeConfigOptions> = {}) {
    const logger = new RecordingLogger();
    const levels: string[] = [];
    config = new RuntimeConfig({
      path: file,
      pollMs: 3_600_000,
      startup: STARTUP,
      validLogLevels: LOG_LEVELS,
      logger,
      onLogLevel: (level) => levels.push(level),
      ...options,
    });
    return { config, logger, levels };
  }

  const values = (runtime: RuntimeConfig) => ({ forcePayoutFailure: runtime.forcePayoutFailure(), logLevel: runtime.logLevel() });

  it("keeps the startup values and watches nothing without a file path", async () => {
    const { config: runtime } = watcher({ path: null });
    await runtime.start();

    expect(values(runtime)).toEqual(STARTUP);
    await expect(runtime.reload()).resolves.toBe(false);
  });

  it("takes a missing file as the startup values, and picks the file up once it appears", async () => {
    const { config: runtime, levels } = watcher();
    await runtime.start();
    expect(values(runtime)).toEqual(STARTUP);

    await writeFile(file, '{"FORCE_PAYOUT_FAILURE": true, "LOG_LEVEL": "warn"}');
    await expect(runtime.reload()).resolves.toBe(true);

    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "warn" });
    expect(levels).toEqual(["warn"]);
  });

  it("takes a key only the file sets from the file, gives a key it lacks the default, and restores all when it goes", async () => {
    await writeFile(file, '{"FORCE_PAYOUT_FAILURE": true}');
    const { config: runtime } = watcher();
    await runtime.start();
    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "info" });

    await unlink(file);
    await runtime.reload();
    expect(values(runtime)).toEqual(STARTUP);
  });

  it("applies defaults, then the file, then the environment: a key the environment set wins over the file", async () => {
    await writeFile(file, '{"FORCE_PAYOUT_FAILURE": true, "LOG_LEVEL": "debug"}');
    const { config: runtime } = watcher({ startup: { forcePayoutFailure: false, logLevel: "error" }, fromEnv: ["logLevel"] });
    await runtime.start();

    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "error" });
  });

  it("says and changes nothing when the text is the same as last time", async () => {
    await writeFile(file, '{"FORCE_PAYOUT_FAILURE": true}');
    const { config: runtime, logger } = watcher();
    await runtime.start();
    const lines = logger.lines.length;

    await expect(runtime.reload()).resolves.toBe(false);
    expect(logger.lines).toHaveLength(lines);
  });

  it("keeps the last good value of a wrong one and warns, while an absent key goes back to its startup value", async () => {
    await writeFile(file, '{"FORCE_PAYOUT_FAILURE": true, "LOG_LEVEL": "debug"}');
    const { config: runtime, logger } = watcher();
    await runtime.start();

    await writeFile(file, '{"FORCE_PAYOUT_FAILURE": "maybe"}');
    await runtime.reload();
    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "info" });
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { problem: "FORCE_PAYOUT_FAILURE must be true or false" } }));

    await writeFile(file, "not json at all");
    await runtime.reload();
    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "info" });
  });

  it("notices a change by itself while it runs, and nothing any more once it is stopped", async () => {
    await writeFile(file, "{}");
    const { config: runtime } = watcher({ debounceMs: 5 });
    await runtime.start();

    await writeFile(file, '{"LOG_LEVEL": "debug"}');
    await eventually(() => runtime.logLevel() === "debug");

    runtime.stop();
    await writeFile(file, '{"LOG_LEVEL": "warn"}');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.logLevel()).toBe("debug");
  });
});
