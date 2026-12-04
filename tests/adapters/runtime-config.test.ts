import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RuntimeConfig, parseRuntimeConfig } from "../../src/adapters/config/runtime-config.js";
import type { RuntimeConfigOptions } from "../../src/adapters/config/runtime-config.js";
import { LOG_LEVELS } from "../../src/config.js";
import { RecordingLogger } from "../support/harness.js";

const STARTUP = { forcePayoutFailure: false, logLevel: "info" };

describe("parseRuntimeConfig", () => {
  it("reads the flag as a boolean or as the text true or false, and a known log level", () => {
    expect(parseRuntimeConfig('{"forcePayoutFailure": true, "logLevel": "debug"}', LOG_LEVELS)).toEqual({ values: { forcePayoutFailure: true, logLevel: "debug" }, problems: [], invalidKeys: [] });
    expect(parseRuntimeConfig('{"forcePayoutFailure": "false"}', LOG_LEVELS).values).toEqual({ forcePayoutFailure: false });
  });

  it("ignores keys it does not know", () => {
    expect(parseRuntimeConfig('{"colour": "blue"}', LOG_LEVELS)).toEqual({ values: {}, problems: [], invalidKeys: [] });
  });

  it("names each wrong value by key, and a file that is no JSON object as wrong in every key", () => {
    expect(parseRuntimeConfig('{"forcePayoutFailure": "yes", "logLevel": "loud"}', LOG_LEVELS)).toEqual({
      values: {},
      problems: ["forcePayoutFailure must be true or false", `logLevel must be one of: ${LOG_LEVELS.join(", ")}`],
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
      filePath: file,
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

  /** Polls the condition until it holds; fails after `ms`. */
  async function eventually(condition: () => boolean, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("the condition did not come true in time");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("keeps the startup values and watches nothing without a file path", async () => {
    const { config: runtime } = watcher({ filePath: null });
    await runtime.start();

    expect(values(runtime)).toEqual(STARTUP);
    await expect(runtime.reload()).resolves.toBe(false);
  });

  it("takes a missing file as the startup values, and picks the file up once it appears", async () => {
    const { config: runtime, levels } = watcher();
    await runtime.start();
    expect(values(runtime)).toEqual(STARTUP);

    await writeFile(file, '{"forcePayoutFailure": true, "logLevel": "warn"}');
    await expect(runtime.reload()).resolves.toBe(true);

    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "warn" });
    expect(levels).toEqual(["warn"]);
  });

  it("takes a key only the file sets from the file, gives a key it lacks the default, and restores all when it goes", async () => {
    await writeFile(file, '{"forcePayoutFailure": true}');
    const { config: runtime } = watcher();
    await runtime.start();
    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "info" });

    await unlink(file);
    await runtime.reload();
    expect(values(runtime)).toEqual(STARTUP);
  });

  it("applies defaults, then the file, then the environment: a key the environment set wins over the file", async () => {
    await writeFile(file, '{"forcePayoutFailure": true, "logLevel": "debug"}');
    const { config: runtime } = watcher({ startup: { forcePayoutFailure: false, logLevel: "error" }, fromEnv: ["logLevel"] });
    await runtime.start();

    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "error" });
  });

  it("says and changes nothing when the text is the same as last time", async () => {
    await writeFile(file, '{"forcePayoutFailure": true}');
    const { config: runtime, logger } = watcher();
    await runtime.start();
    const lines = logger.lines.length;

    await expect(runtime.reload()).resolves.toBe(false);
    expect(logger.lines).toHaveLength(lines);
  });

  it("keeps the last good value of a wrong one and warns, while an absent key goes back to its startup value", async () => {
    await writeFile(file, '{"forcePayoutFailure": true, "logLevel": "debug"}');
    const { config: runtime, logger } = watcher();
    await runtime.start();

    await writeFile(file, '{"forcePayoutFailure": "maybe"}');
    await runtime.reload();
    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "info" });
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: { problem: "forcePayoutFailure must be true or false" } }));

    await writeFile(file, "not json at all");
    await runtime.reload();
    expect(values(runtime)).toEqual({ forcePayoutFailure: true, logLevel: "info" });
  });

  it("keeps the last values and warns when the file cannot be read, and never throws", async () => {
    await writeFile(file, '{"forcePayoutFailure": true}');
    let broken = false;
    const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const { config: runtime, logger } = watcher({ readFile: (path) => (broken ? Promise.reject(denied) : readFile(path, "utf8")) });
    await runtime.start();

    broken = true;
    await expect(runtime.reload()).resolves.toBe(false);
    expect(runtime.forcePayoutFailure()).toBe(true);
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining("cannot be read") }));
  });

  it("follows a ConfigMap-style update, where the file is a link into ..data and the update swaps the ..data link", async () => {
    const write = async (version: string, content: string) => {
      await mkdir(join(dir, version));
      await writeFile(join(dir, version, "runtime.json"), content);
      await symlink(version, join(dir, "..data_tmp"));
      await rename(join(dir, "..data_tmp"), join(dir, "..data"));
    };
    await write("v1", '{"forcePayoutFailure": false}');
    await symlink(join("..data", "runtime.json"), file);
    const { config: runtime } = watcher({ debounceMs: 5 });
    await runtime.start();

    await write("v2", '{"forcePayoutFailure": true}');

    await eventually(() => runtime.forcePayoutFailure());
  });

  it("notices a change by itself through the poll alone", async () => {
    await writeFile(file, "{}");
    const { config: runtime } = watcher({ pollMs: 20, debounceMs: 3_600_000 });
    await runtime.start();

    await writeFile(file, '{"forcePayoutFailure": true}');
    await eventually(() => runtime.forcePayoutFailure());
  });

  it("notices a change by itself through the directory watch, with a poll that never comes", async () => {
    await writeFile(file, "{}");
    const { config: runtime } = watcher({ debounceMs: 5 });
    await runtime.start();

    await writeFile(file, '{"logLevel": "debug"}');
    await eventually(() => runtime.logLevel() === "debug");
  });

  it("can be stopped twice, and stopped without a start", () => {
    const { config: runtime } = watcher();
    runtime.stop();
    runtime.stop();
  });
});
