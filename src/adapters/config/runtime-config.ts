import type { RuntimeSettings } from "../../usecases/ports.js";
import { WatchedFile } from "./watched-file.js";
import type { WatchedFileOptions } from "./watched-file.js";

// Runtime keys (ADR-037) from one JSON object, e.g. {"FORCE_PAYOUT_FAILURE": "true", "LOG_LEVEL": "debug"}. The order is
// defaults, then the file, then the environment: a key the environment set keeps that value (the chart sets none, so in
// a cluster the file decides). A missing file means the startup values; a wrong file or value is ignored with a warning
// and the last good value stays, so a typo cannot switch the flag off or the logs to nothing. A key that is none of
// these gets a warning too.

export interface RuntimeValues {
  forcePayoutFailure: boolean;
  logLevel: string;
}

type Key = keyof RuntimeValues;

/** What the file calls each key: the name of its environment variable. */
const NAMES: { [K in Key]: string } = { forcePayoutFailure: "FORCE_PAYOUT_FAILURE", logLevel: "LOG_LEVEL" };

/** Without a path nothing is watched and the startup values stay. */
export interface RuntimeConfigOptions extends Pick<WatchedFileOptions, "path" | "pollMs" | "logger" | "debounceMs"> {
  /** Defaults with the environment applied, from loadConfig. */
  startup: RuntimeValues;
  /** Keys the environment set: they keep their startup value whatever the file says. */
  fromEnv?: readonly Key[];
  validLogLevels: readonly string[];
  /** Told the new level whenever the effective log level changes. */
  onLogLevel?: (level: string) => void;
}

export interface ParsedRuntimeConfig {
  values: Partial<RuntimeValues>;
  problems: string[];
  /** Keys whose value is wrong (every key, when the whole file is): they keep their last good value. */
  invalidKeys: Key[];
}

/** Each key's reader: the value, or undefined when it is not one the key takes. */
const READERS: { [K in Key]: (value: unknown, logLevels: readonly string[]) => RuntimeValues[K] | undefined } = {
  // The chart writes texts; in a file made by hand a JSON boolean is as natural.
  forcePayoutFailure: (value) => (typeof value === "boolean" ? value : value === "true" ? true : value === "false" ? false : undefined),
  logLevel: (value, logLevels) => (typeof value === "string" && logLevels.includes(value) ? value : undefined),
};

const KEYS = Object.keys(READERS) as Key[];

/** Reads the file's text; it never throws. What is wrong is named in `problems`, what is right is in `values`. */
export function parseRuntimeConfig(text: string, validLogLevels: readonly string[]): ParsedRuntimeConfig {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { values: {}, problems: ["the file is no valid JSON"], invalidKeys: KEYS };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { values: {}, problems: ["the file must hold one JSON object"], invalidKeys: KEYS };
  const given = json as Record<string, unknown>;
  const parsed: ParsedRuntimeConfig = { values: {}, problems: [], invalidKeys: [] };
  for (const name of Object.keys(given)) {
    if (!Object.values(NAMES).includes(name)) parsed.problems.push(`${name} is no runtime key`);
  }
  for (const key of KEYS) {
    const name = NAMES[key];
    if (given[name] === undefined) continue;
    const value = READERS[key](given[name], validLogLevels);
    if (value === undefined) {
      parsed.problems.push(`${name} must be ${key === "logLevel" ? `one of: ${validLogLevels.join(", ")}` : "true or false"}`);
      parsed.invalidKeys.push(key);
    } else {
      Object.assign(parsed.values, { [key]: value });
    }
  }
  return parsed;
}

export class RuntimeConfig implements RuntimeSettings {
  private current: RuntimeValues;
  private readonly file: WatchedFile;

  constructor(private readonly options: RuntimeConfigOptions) {
    this.current = { ...options.startup };
    const { path, pollMs, logger, debounceMs } = options;
    this.file = new WatchedFile({ path, name: "runtime configuration", pollMs, logger, debounceMs, onText: (text) => this.apply(text) });
  }

  forcePayoutFailure(): boolean {
    return this.current.forcePayoutFailure;
  }

  logLevel(): string {
    return this.current.logLevel;
  }

  start(): Promise<void> {
    return this.file.start();
  }

  stop(): void {
    this.file.stop();
  }

  /** Reads the file now; true when an effective value changed. */
  reload(): Promise<boolean> {
    return this.file.reload();
  }

  private apply(text: string | null): boolean {
    const { logger, startup } = this.options;
    const next: RuntimeValues = { ...startup };
    if (text !== null) {
      const parsed = parseRuntimeConfig(text, this.options.validLogLevels);
      for (const problem of parsed.problems) logger.warn({ problem }, "The runtime configuration file has a problem");
      Object.assign(next, parsed.values);
      // The environment comes last; a wrong value keeps its last good one, not the startup one.
      for (const key of this.options.fromEnv ?? []) Object.assign(next, { [key]: startup[key] });
      for (const key of parsed.invalidKeys) Object.assign(next, { [key]: this.current[key] });
    }
    const before = this.current;
    this.current = next;
    if (next.forcePayoutFailure === before.forcePayoutFailure && next.logLevel === before.logLevel) return false;
    logger.info({ forcePayoutFailure: next.forcePayoutFailure, logLevel: next.logLevel }, "The runtime configuration changed");
    if (next.logLevel !== before.logLevel) this.options.onLogLevel?.(next.logLevel);
    return true;
  }
}
