import {
  BrokenCircuitError,
  BulkheadRejectedError,
  CountBreaker,
  DelegateBackoff,
  ExponentialBackoff,
  TaskCancelledError,
  TimeoutStrategy,
  bulkhead,
  circuitBreaker,
  handleWhen,
  retry,
  timeout,
  wrap,
} from "cockatiel";
import type { IBackoff } from "cockatiel";

/**
 * How an outgoing call behaves when the other side is slow or failing (ADR-067): a bounded wait, a few more attempts
 * within a time budget, then fast failures while it stays down, and never more than a few calls at once, so one sick
 * dependency cannot tie up every request. Every value has a default.
 */
export interface ResilienceSettings {
  /** One attempt. Default 3000. */
  timeoutMs?: number;
  /** Attempts per call, the first one included. Default 3. */
  attempts?: number;
  /** The first wait before another attempt and the longest one (exponential, with jitter). Defaults 250 and 2000. */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** No attempt starts later than this after the call began. Default 6000: with the last attempt 9 s in all. */
  budgetMs?: number;
  /** The circuit opens when more than half of the last 20 attempts failed, but not before this many. Default 5. */
  breakerAfter?: number;
  /** How long the circuit stays open before trial attempts. Default 10000. */
  breakerOpenMs?: number;
  /** Calls to the other side at the same time; one more is refused at once. Default 20. */
  maxConcurrent?: number;
  /** How many of those may be for one organization. Default half of them. */
  maxConcurrentPerTenant?: number;
  fetch?: typeof fetch;
}

/** A failure of the other side, whatever the protocol, with what the policy has to know about it. */
export class FailedCall extends Error {
  constructor(
    message: string,
    /** The same call may well pass a moment later: the other side is busy or down, it did not refuse. */
    readonly temporary: boolean,
    /** The wait the answer asks for before the next call; null when it asks for none. */
    readonly retryAfterMs: number | null = null,
    /** The other side's own code for it; null when it named none. */
    readonly problem: string | null = null,
  ) {
    super(message);
    this.name = "FailedCall";
  }
}

/** An answer with an HTTP status the call does not take. `code` is the `code` of an RFC 9457 body, when it had one. */
export class UnexpectedStatus extends FailedCall {
  constructor(
    readonly status: number,
    readonly code: string | null = null,
    detail?: string,
    retryAfterMs: number | null = null,
  ) {
    super(detail === undefined ? `HTTP ${status}` : `HTTP ${status}: ${detail}`, status === 429 || status >= 500, retryAfterMs, code);
    this.name = "UnexpectedStatus";
  }
}

/** A cached token was refused (revoked, or the identity provider restarted with new keys): worth one more try with a new one. */
export class StaleToken extends FailedCall {
  constructor() {
    super("the cached token was refused", true);
    this.name = "StaleToken";
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The parsed JSON, or null for text that is none. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Worth another attempt: the network failed, an attempt timed out, or the other side is busy or down. */
export function mayPassSoon(error: unknown): boolean {
  if (error instanceof TaskCancelledError) return true;
  if (error instanceof FailedCall) return error.temporary;
  // fetch: a TypeError when the network fails; AbortError or TimeoutError when its signal fires.
  return error instanceof TypeError || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

/** The organization has its share of the calls to one side under way. */
export class TenantShareTaken extends Error {
  constructor() {
    super("too many calls of this organization at the same time");
    this.name = "TenantShareTaken";
  }
}

/** Refused here, without asking the other side: its circuit is open or too many calls to it are under way. */
export const refusedAtOnce = (error: unknown): boolean =>
  error instanceof BrokenCircuitError || error instanceof BulkheadRejectedError || error instanceof TenantShareTaken;

/** The other side cannot be used right now, whatever is asked of it. */
export const isOutage = (error: unknown): boolean => mayPassSoon(error) || refusedAtOnce(error);

/** What a side that works answers about one organization alone. All of them share its circuit, so it must not open for one. */
const ABOUT_ONE_TENANT: ReadonlySet<string> = new Set(["tenant_not_ready"]);

// Tried again like the rest, but they say nothing about the other side's health: a stale token, and one organization's trouble.
const countsAgainstCircuit = (error: unknown): boolean =>
  mayPassSoon(error) && !(error instanceof StaleToken) && !(error instanceof FailedCall && ABOUT_ONE_TENANT.has(error.problem ?? ""));

/** The wait a Retry-After header asks for, in seconds or until a date; null without one or for anything else. */
export function retryAfterMs(headers: Pick<Headers, "get">, now = Date.now()): number | null {
  const value = headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Only the HTTP form of a date: Date.parse also takes "-1" and "1.5".
  const date = /^[A-Za-z]{3}, /.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** What the failed answer asked for, also when a client has wrapped its error in one of its own. */
function askedWaitMs(error: unknown): number {
  if (error instanceof FailedCall) return error.retryAfterMs ?? 0;
  return error instanceof Error && error.cause !== undefined ? askedWaitMs(error.cause) : 0;
}

/** Runs a call under a policy. */
export interface CallPolicy {
  execute: <T>(call: () => Promise<T>) => Promise<T>;
}

/**
 * Another attempt, after a growing pause with jitter, for a failure that `shouldRetry` accepts: never sooner than the
 * other side's Retry-After, and none that would start after the budget. The failure then reaches the caller at once.
 */
export function retryPolicy(settings: ResilienceSettings = {}, shouldRetry: (error: unknown) => boolean = mayPassSoon): CallPolicy {
  const { attempts = 3, retryInitialMs = 250, retryMaxMs = 2000, budgetMs = 6000 } = settings;
  const exponential = new ExponentialBackoff({ initialDelay: retryInitialMs, maxDelay: retryMaxMs });
  return {
    // A cockatiel policy per call, as only a call knows when it began; there is nothing in it that calls should share.
    execute: (call) => {
      const lastStart = Date.now() + budgetMs;
      let pause: IBackoff<unknown> | null = null;
      const inBudget = (error: unknown) => Date.now() + Math.max(askedWaitMs(error), retryInitialMs) <= lastStart;
      return retry(
        handleWhen((error) => shouldRetry(error) && inBudget(error)),
        {
          maxAttempts: Math.max(0, attempts - 1),
          backoff: new DelegateBackoff<{ result: unknown }>(({ result }) => {
            pause = pause === null ? exponential.next() : pause.next(undefined);
            const asked = askedWaitMs((result as { error?: unknown }).error);
            return Math.min(Math.max(pause.duration, asked), Math.max(0, lastStart - Date.now()));
          }),
        },
      ).execute(call);
    },
  };
}

const CIRCUIT_WINDOW = 20;
const CIRCUIT_TRIALS = 2;

/**
 * The circuit of one remote side: it opens when most of the latest attempts fail, not only when they fail in a row, and
 * while it is open a call fails at once. Then two trial attempts decide, and one failure among them opens it again.
 */
export function circuitPolicy(settings: ResilienceSettings = {}) {
  const minimumNumberOfCalls = settings.breakerAfter ?? 5;
  return circuitBreaker(handleWhen(countsAgainstCircuit), {
    halfOpenAfter: settings.breakerOpenMs ?? 10_000,
    halfOpenSampling: { calls: CIRCUIT_TRIALS, threshold: 0 },
    breaker: new CountBreaker({ threshold: 0.5, size: Math.max(CIRCUIT_WINDOW, minimumNumberOfCalls), minimumNumberOfCalls }),
  });
}

/** One attempt's time limit; it aborts the attempt's signal, so the request itself stops. */
export function attemptTimeout(settings: ResilienceSettings = {}) {
  return timeout(settings.timeoutMs ?? 3000, TimeoutStrategy.Aggressive);
}

/**
 * The calls to one remote side at the same time, in all and for one organization: while the side is slow, a busy
 * organization would otherwise hold every place. No queue: waiting for a place would only add to the caller's wait.
 */
export function concurrencyLimit(settings: ResilienceSettings = {}) {
  const places = settings.maxConcurrent ?? 20;
  const share = settings.maxConcurrentPerTenant ?? Math.ceil(places / 2);
  const all = bulkhead(places, 0);
  const underWay = new Map<string, number>();
  return {
    /** Without a tenant only the limit for all counts. */
    async execute<T>(call: () => Promise<T>, tenantId?: string): Promise<T> {
      if (tenantId === undefined) return all.execute(call);
      const before = underWay.get(tenantId) ?? 0;
      if (before >= share) throw new TenantShareTaken();
      underWay.set(tenantId, before + 1);
      try {
        return await all.execute(call);
      } finally {
        const left = (underWay.get(tenantId) ?? 1) - 1;
        if (left === 0) underWay.delete(tenantId);
        else underWay.set(tenantId, left);
      }
    },
  };
}

/**
 * Concurrency limit, then retry, then circuit, then timeout. The limit is outermost: a refused call is not tried again,
 * and the circuit would take a refusal, an error it does not know, for a success while it is half-open. The retry is
 * outside the circuit, so every attempt passes it and has a timeout of its own. One policy per remote side, shared by
 * all its calls, so an outage costs one fast failure per call instead of a timeout each.
 */
export function resiliencePolicy(settings: ResilienceSettings = {}) {
  const limit = concurrencyLimit(settings);
  const again = retryPolicy(settings);
  const attempt = wrap(circuitPolicy(settings), attemptTimeout(settings));
  return {
    execute: <T>(call: (context: { signal: AbortSignal }) => Promise<T>, tenantId?: string): Promise<T> =>
      limit.execute(() => again.execute(() => attempt.execute(call)), tenantId),
  };
}

// A problem body is small; a broken server could send anything, so only the start is read.
const PROBLEM_READ_LIMIT = 8192;

/** The error for an answer the call does not take, with the problem's code, a short detail and the wait it asks for. */
export async function unexpectedStatus(response: Response): Promise<UnexpectedStatus> {
  const waitMs = retryAfterMs(response.headers);
  const body = parseJson((await response.text().catch(() => "")).slice(0, PROBLEM_READ_LIMIT));
  if (!isObject(body)) return new UnexpectedStatus(response.status, null, undefined, waitMs);
  const code = typeof body["code"] === "string" ? body["code"] : null;
  const detail = typeof body["detail"] === "string" ? body["detail"].slice(0, 200) : undefined;
  return new UnexpectedStatus(response.status, code, detail, waitMs);
}

/** A short text for a log line or a stored error; it never holds a request header. */
export function describeFailure(error: unknown): string {
  if (error instanceof BrokenCircuitError) return "circuit open";
  if (error instanceof BulkheadRejectedError) return "too many calls at the same time";
  if (error instanceof TenantShareTaken) return error.message;
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300);
}
