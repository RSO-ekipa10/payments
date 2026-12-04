import {
  BrokenCircuitError,
  ConsecutiveBreaker,
  ExponentialBackoff,
  TaskCancelledError,
  TimeoutStrategy,
  circuitBreaker,
  handleWhen,
  retry,
  timeout,
  wrap,
} from "cockatiel";

// Every outgoing HTTP call goes through one of these policies (REL-04): a timeout per attempt, retries with exponential
// backoff and jitter for what may pass soon, and a circuit breaker. Each remote side gets a policy of its own, so the
// provider being down never opens the circuit in front of another service.

export interface ResilienceSettings {
  /** One attempt. Default 3000. */
  timeoutMs?: number;
  /** Attempts per call, the first one included. Default 3. */
  attempts?: number;
  /** The first wait before another attempt and the longest one. Defaults 250 and 2000. */
  retryInitialMs?: number;
  retryMaxMs?: number;
  /** Failures in a row that open the circuit, and how long it stays open before one trial call. Defaults 5 and 10000. */
  breakerAfter?: number;
  breakerOpenMs?: number;
  fetch?: typeof fetch;
}

/** An answer with a status the call does not take. `code` is the `code` of an RFC 9457 body, when it had one. */
export class UnexpectedStatus extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null = null,
    detail?: string,
  ) {
    super(detail === undefined ? `HTTP ${status}` : `HTTP ${status}: ${detail}`);
    this.name = "UnexpectedStatus";
  }
}

/** A 401 to a cached token (revoked, or the identity provider restarted with new keys): worth one more try with a new one. */
export class StaleToken extends UnexpectedStatus {
  constructor() {
    super(401, "invalid_token", "the cached token was refused");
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

/** The same call may well pass a moment later: the network failed, an attempt timed out, the other side is busy or down. */
export function mayPassSoon(error: unknown): boolean {
  if (error instanceof TaskCancelledError || error instanceof StaleToken) return true;
  if (error instanceof UnexpectedStatus) return error.status === 429 || error.status >= 500;
  // fetch: a TypeError when the network fails; AbortError or TimeoutError when its signal fires.
  return error instanceof TypeError || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

/** The other side cannot be used right now, whatever is asked of it. */
export const isOutage = (error: unknown): boolean => mayPassSoon(error) || error instanceof BrokenCircuitError;

// A stale token says nothing about the other side's health, so it is retried without counting toward the circuit.
const countsAgainstCircuit = (error: unknown): boolean => mayPassSoon(error) && !(error instanceof StaleToken);

export function resiliencePolicy(settings: ResilienceSettings) {
  // The retry is outermost, so every attempt passes the breaker and has a timeout of its own.
  return wrap(
    retry(handleWhen(mayPassSoon), {
      maxAttempts: Math.max(0, (settings.attempts ?? 3) - 1),
      backoff: new ExponentialBackoff({ initialDelay: settings.retryInitialMs ?? 250, maxDelay: settings.retryMaxMs ?? 2000 }),
    }),
    circuitBreaker(handleWhen(countsAgainstCircuit), {
      halfOpenAfter: settings.breakerOpenMs ?? 10_000,
      breaker: new ConsecutiveBreaker(settings.breakerAfter ?? 5),
    }),
    timeout(settings.timeoutMs ?? 3000, TimeoutStrategy.Aggressive),
  );
}

// A problem body is small; a broken server could send anything, so only the start is read.
const PROBLEM_READ_LIMIT = 8192;

/** The error for an answer the call does not take, with the problem's code and a short detail. */
export async function unexpectedStatus(response: Response): Promise<UnexpectedStatus> {
  const body = parseJson((await response.text().catch(() => "")).slice(0, PROBLEM_READ_LIMIT));
  if (!isObject(body)) return new UnexpectedStatus(response.status);
  const code = typeof body["code"] === "string" ? body["code"] : null;
  const detail = typeof body["detail"] === "string" ? body["detail"].slice(0, 200) : undefined;
  return new UnexpectedStatus(response.status, code, detail);
}

/** A short text for a log line or a stored error; it never holds a request header. */
export function describeFailure(error: unknown): string {
  if (error instanceof BrokenCircuitError) return "circuit open";
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300);
}
