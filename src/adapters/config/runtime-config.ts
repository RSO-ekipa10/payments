import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger, RuntimeSettings } from "../../usecases/ports.js";

// Runtime keys (ADR-037) from a file the chart mounts from a ConfigMap, read at start and again whenever it changes,
// without a restart.
// - An update of a ConfigMap volume swaps a link ("..data") inside the mounted directory; the file itself never
//   "changes". So the directory is watched (any event there means a read), and the file is polled as well, because a
//   watch can miss an update. A subPath mount is never updated at all, so the chart does not use one.
// - The file is one JSON object, e.g. {"forcePayoutFailure": true, "logLevel": "debug"}; unknown keys are ignored.
// - The order is defaults, then the file, then the environment: a key the environment set keeps that value (the chart
//   sets none, so in a cluster the file decides). A missing file means the startup values; a wrong file or value is
//   ignored with a warning and the last good value stays, so a typo cannot switch the flag off or the logs to nothing.

export interface RuntimeValues {
  forcePayoutFailure: boolean;
  logLevel: string;
}

type Key = keyof RuntimeValues;

export interface RuntimeConfigOptions {
  /** The mounted file; null: nothing is watched and the startup values stay. */
  filePath: string | null;
  /** The file is read this often whatever the watch says. */
  pollMs: number;
  /** Defaults with the environment applied, from loadConfig. */
  startup: RuntimeValues;
  /** Keys the environment set: they keep their startup value whatever the file says. */
  fromEnv?: readonly Key[];
  validLogLevels: readonly string[];
  logger: Logger;
  /** Told the new level whenever the effective log level changes. */
  onLogLevel?: (level: string) => void;
  /** For the tests. */
  readFile?: (path: string) => Promise<string>;
  /** Watch events are gathered this long before one read. */
  debounceMs?: number;
}

export interface ParsedRuntimeConfig {
  values: Partial<RuntimeValues>;
  problems: string[];
  /** Keys whose value is wrong (every key, when the whole file is): they keep their last good value. */
  invalidKeys: Key[];
}

/** Each key's reader: the value, or undefined when it is not one the key takes. */
const READERS: { [K in Key]: (value: unknown, logLevels: readonly string[]) => RuntimeValues[K] | undefined } = {
  // A ConfigMap value is easily written as text, so "true" and "false" count too.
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
  for (const key of KEYS) {
    if (given[key] === undefined) continue;
    const value = READERS[key](given[key], validLogLevels);
    if (value === undefined) {
      parsed.problems.push(key === "logLevel" ? `logLevel must be one of: ${validLogLevels.join(", ")}` : `${key} must be true or false`);
      parsed.invalidKeys.push(key);
    } else {
      Object.assign(parsed.values, { [key]: value });
    }
  }
  return parsed;
}

export class RuntimeConfig implements RuntimeSettings {
  private current: RuntimeValues;
  /** The text of the last read (null: no file); undefined before the first. */
  private lastText: string | null | undefined = undefined;
  private watcher: FSWatcher | null = null;
  private poll: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private reading: Promise<boolean> = Promise.resolve(false);

  constructor(private readonly options: RuntimeConfigOptions) {
    this.current = { ...options.startup };
  }

  forcePayoutFailure(): boolean {
    return this.current.forcePayoutFailure;
  }

  logLevel(): string {
    return this.current.logLevel;
  }

  /** Reads the file once, then watches its directory and polls. Never throws: an unreadable file keeps the startup values. */
  async start(): Promise<void> {
    const { filePath, logger } = this.options;
    if (filePath === null) return;
    await this.reload();
    try {
      this.watcher = watch(dirname(filePath), { persistent: false }, () => this.readSoon());
      this.watcher.on("error", (error) => logger.warn({ err: error }, "Watching the runtime configuration failed; the poll goes on"));
    } catch (error) {
      logger.warn({ err: error }, "The runtime configuration cannot be watched; only the poll reads it");
    }
    this.poll = setInterval(() => void this.reload(), this.options.pollMs);
    this.poll.unref();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.poll) clearInterval(this.poll);
    if (this.debounce) clearTimeout(this.debounce);
    this.poll = null;
    this.debounce = null;
  }

  /** Reads the file now; true when an effective value changed. Reads take turns. */
  reload(): Promise<boolean> {
    this.reading = this.reading.then(() => this.read());
    return this.reading;
  }

  private readSoon(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.reload();
    }, this.options.debounceMs ?? 100);
    this.debounce.unref();
  }

  private async read(): Promise<boolean> {
    const { filePath, logger, startup } = this.options;
    if (filePath === null) return false;
    let text: string | null;
    try {
      text = await (this.options.readFile ?? ((path) => readFile(path, "utf8")))(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn({ err: error }, "The runtime configuration file cannot be read; the last values stay");
        return false;
      }
      text = null;
    }
    if (text === this.lastText) return false;
    this.lastText = text;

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
