import { isDeepStrictEqual } from "node:util";
import { FlagdCore, MemoryStorage } from "@openfeature/flagd-core";
import type { EvaluationContext, JsonValue, Logger as SdkLogger, Provider, ResolutionDetails } from "@openfeature/server-sdk";
import { WatchedFile } from "../config/watched-file.js";
import type { WatchedFileOptions } from "../config/watched-file.js";

// flagd's own provider can read a file too, but gives up for good when the file is missing or broken at start, and takes
// any JSON as flags. So only its core is used here, which parses the format and decides.

/** The core reports a problem by its result as well, so its own lines would only double ours. */
const QUIET: SdkLogger = { error: () => undefined, warn: () => undefined, info: () => undefined, debug: () => undefined };

const NO_FLAGS = new FlagdCore(undefined, QUIET);

/** What decides a flag, in the file's words; the metadata does not. */
interface FlagState {
  state: string;
  defaultVariant: string;
  targeting?: unknown;
}

interface FlagSet {
  core: FlagdCore;
  states: Record<string, FlagState>;
}

/** Reads the file's text; throws when it is not a valid file in flagd's format with every one of `flags` in it. */
function parseFlags(text: string | null, flags: readonly string[]): FlagSet {
  if (text === null) throw new Error("There is no file");
  // The rules are interpreted: compiled, they would become code made from the file.
  const storage = new MemoryStorage(QUIET, { disableDynamicCodeGeneration: true });
  // Strict: otherwise a rule without its list is taken, and matches nobody without a word.
  storage.setConfigurations(text, true);
  const core = new FlagdCore(storage, QUIET);
  const definitions = (JSON.parse(text) as { flags: Record<string, FlagState> }).flags;
  const states: FlagSet["states"] = {};
  for (const flag of flags) {
    // The schema knows neither which flags there have to be nor that they are booleans; deciding one shows both.
    const { errorCode, errorMessage } = core.resolveBooleanEvaluation(flag, true, { targetingKey: "", tenant: "" });
    const definition = definitions[flag];
    if (errorCode !== undefined || definition === undefined) throw new Error(errorMessage ?? `The flag ${flag} cannot be decided`);
    const { state, defaultVariant, targeting } = definition;
    states[flag] = targeting === undefined ? { state, defaultVariant } : { state, defaultVariant, targeting };
  }
  return { core, states };
}

/** One line for the log: the schema's errors come as indented JSON, those of JSON.parse as the cause. */
function problemOf(error: unknown): string {
  const { message, cause } = error as Error;
  return (cause instanceof Error ? `${message}: ${cause.message}` : message).replace(/\s+/g, " ").slice(0, 400);
}

export interface FlagFileOptions extends Pick<WatchedFileOptions, "path" | "pollMs" | "logger" | "debounceMs"> {
  /** The flags the service asks for, all of them booleans: a file without one of them is not valid. */
  flags: readonly string[];
}

/**
 * The provider of OpenFeature over a mounted file in flagd's format, read and decided inside the process: no request
 * depends on another service. A change counts as soon as the file is read again. A file that is broken, gone or not what
 * the service knows changes nothing: the last valid one stays. Before the first valid one no flag is found, which leaves
 * the caller with its own default.
 */
export class FlagFileProvider implements Provider {
  readonly metadata = { name: "flag-file" };
  readonly runsOn = "server";
  private readonly file: WatchedFile;
  /** The last valid file; null before the first. */
  private current: FlagSet | null = null;

  constructor(private readonly options: FlagFileOptions) {
    const { path, pollMs, logger, debounceMs } = options;
    this.file = new WatchedFile({ path, name: "feature flags", pollMs, logger, debounceMs, onText: (text) => this.accept(text) });
  }

  private get core(): FlagdCore {
    return this.current?.core ?? NO_FLAGS;
  }

  initialize(): Promise<void> {
    return this.file.start();
  }

  onClose(): Promise<void> {
    this.file.stop();
    return Promise.resolve();
  }

  resolveBooleanEvaluation(flag: string, fallback: boolean, context: EvaluationContext): Promise<ResolutionDetails<boolean>> {
    return Promise.resolve(this.core.resolveBooleanEvaluation(flag, fallback, context));
  }

  resolveStringEvaluation(flag: string, fallback: string, context: EvaluationContext): Promise<ResolutionDetails<string>> {
    return Promise.resolve(this.core.resolveStringEvaluation(flag, fallback, context));
  }

  resolveNumberEvaluation(flag: string, fallback: number, context: EvaluationContext): Promise<ResolutionDetails<number>> {
    return Promise.resolve(this.core.resolveNumberEvaluation(flag, fallback, context));
  }

  resolveObjectEvaluation<T extends JsonValue>(flag: string, fallback: T, context: EvaluationContext): Promise<ResolutionDetails<T>> {
    return Promise.resolve(this.core.resolveObjectEvaluation(flag, fallback, context));
  }

  /** Takes a valid text over and logs what it changes; true when a flag did. */
  private accept(text: string | null): boolean {
    const { logger, flags } = this.options;
    const before = this.current;
    let next: FlagSet;
    try {
      next = parseFlags(text, flags);
    } catch (error) {
      logger.warn({ problem: problemOf(error) }, before === null ? "There are no valid feature flags; their defaults count" : "The feature flags are not valid; the last valid ones stay");
      return false;
    }
    this.current = next;
    if (before === null) {
      logger.info({ flags: next.states }, "Read the feature flags");
      return true;
    }
    const changed = flags.filter((flag) => !isDeepStrictEqual(before.states[flag], next.states[flag]));
    for (const flag of changed) logger.info({ flag, from: before.states[flag], to: next.states[flag] }, "A feature flag changed");
    return changed.length > 0;
  }
}
