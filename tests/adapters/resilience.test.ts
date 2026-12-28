import { BrokenCircuitError, BulkheadRejectedError, TaskCancelledError } from "cockatiel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FailedCall, StaleToken, UnexpectedStatus,resiliencePolicy, retryAfterMs, unexpectedStatus } from "../../src/adapters/http/resilience.js";
import type { ResilienceSettings } from "../../src/adapters/http/resilience.js";

const SECOND = 1000;
const status = (code: number, retryAfterSeconds?: number) => new UnexpectedStatus(code, null, undefined, retryAfterSeconds === undefined ? null : retryAfterSeconds * SECOND);

describe("the policy of outgoing calls, with its defaults", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /**
   * A policy, and calls whose attempts end as told: with a value ("slow" after 2 s), an error, or never ("hang"). `starts`
   * holds when each attempt began, from 0.
   */
  function remote(settings: ResilienceSettings = {}) {
    const policy = resiliencePolicy(settings);
    const begin = Date.now();
    const starts: number[] = [];
    const signals: AbortSignal[] = [];
    const call = (...outcomes: (string | Error)[]) => {
      let attempt = 0;
      return policy
        .execute(({ signal }) => {
          starts.push(Date.now() - begin);
          signals.push(signal);
          const outcome = outcomes[Math.min(attempt++, outcomes.length - 1)] ?? "ok";
          if (outcome === "hang") return new Promise<never>(() => undefined);
          if (outcome === "slow") return new Promise<string>((resolve) => setTimeout(() => resolve(outcome), 2 * SECOND));
          return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
        })
        .catch((error: unknown) => error);
    };
    return { call, starts, signals };
  }
  /** Lets the call end, however long it waits. */
  const ended = async <T>(call: Promise<T>): Promise<T> => {
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    return call;
  };

  describe("retry", () => {
    it("makes three attempts at most, after growing waits of up to 2 s", async () => {
      const { call, starts } = remote();
      const failure = await ended(call(status(503)));

      expect(failure).toMatchObject({ status: 503 });
      expect(starts).toHaveLength(3);
      expect(starts[1]).toBeLessThan(400);
      expect(starts[2]! - starts[1]!).toBeLessThanOrEqual(2 * SECOND);
    });

    it("spreads the waits: calls that failed together do not come back together", async () => {
      const waits = new Set<number>();
      for (let n = 0; n < 10; n += 1) {
        const { call, starts } = remote();
        await ended(call(status(503)));
        waits.add(starts[1] ?? -1);
      }
      expect(waits.size).toBeGreaterThan(1);
    });

    it.each([
      ["a failed connection", new TypeError("fetch failed")],
      ["429", status(429)],
      ["500", status(500)],
      ["a refused cached token", new StaleToken()],
      ["a temporary failure of another protocol", new FailedCall("UNAVAILABLE", true)],
    ])("tries again after %s and gives the answer that comes", async (_case, error) => {
      const { call, starts } = remote();
      await expect(ended(call(error, "ok"))).resolves.toBe("ok");
      expect(starts).toHaveLength(2);
    });

    it.each([400, 401, 403, 404, 409, 422])("never repeats a call that was answered %i", async (code) => {
      const { call, starts } = remote();
      await expect(ended(call(status(code)))).resolves.toMatchObject({ status: code });
      expect(starts).toHaveLength(1);
    });

    it("does not come back sooner than the answer's Retry-After", async () => {
      const { call, starts } = remote();
      await expect(ended(call(status(429, 3), "ok"))).resolves.toBe("ok");
      expect(starts).toEqual([0, 3 * SECOND]);
    });

    it("gives up at once when the Retry-After would end after the 6 s of the whole call", async () => {
      const { call, starts } = remote();
      await expect(ended(call(status(503, 6), "ok"))).resolves.toBe("ok");
      expect(starts).toEqual([0, 6 * SECOND]);

      const { call: tooLate, starts: once } = remote();
      const failure = tooLate(status(503, 7), "ok");
      await vi.advanceTimersByTimeAsync(0);
      await expect(failure).resolves.toMatchObject({ status: 503 });
      expect(once).toEqual([0]);
    });

    it("finds the Retry-After of an error that a client wrapped", async () => {
      const { call, starts } = remote();
      await expect(ended(call(new TypeError("no token", { cause: status(503, 4) }), "ok"))).resolves.toBe("ok");
      expect(starts).toEqual([0, 4 * SECOND]);
    });

    it("cuts the last pause short rather than starting after the 6 s", async () => {
      const { call, starts } = remote({ retryInitialMs: 1000, retryMaxMs: 60_000, attempts: 10 });
      await ended(call(status(500)));
      expect(starts.length).toBeGreaterThan(2);
      expect(Math.max(...starts)).toBeLessThanOrEqual(6 * SECOND);
    });

    it("starts no attempt after 6 s: two that hang for 3 s each leave no time for a third", async () => {
      const { call, starts } = remote();
      const began = Date.now();
      let endedAt = 0;
      const failure = call("hang").finally(() => (endedAt = Date.now() - began));

      await expect(ended(failure)).resolves.toBeInstanceOf(TaskCancelledError);
      expect(starts).toHaveLength(2);
      expect(endedAt).toBeLessThan(7 * SECOND);
    });

    it("counts the 6 s from the start of each call, not of the first one", async () => {
      const { call, starts } = remote();
      await call("ok");
      await vi.advanceTimersByTimeAsync(20 * SECOND);
      await expect(ended(call(status(500), "ok"))).resolves.toBe("ok");
      expect(starts).toHaveLength(3);
    });
  });

  it("gives each attempt 3 s and then stops its request", async () => {
    const { call, starts, signals } = remote();
    const answer = call("hang", "ok");

    await vi.advanceTimersByTimeAsync(3 * SECOND - 1);
    expect(signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]?.aborted).toBe(true);

    await expect(ended(answer)).resolves.toBe("ok");
    expect(starts[1]).toBeGreaterThanOrEqual(3 * SECOND);
  });

  describe("circuit", () => {
    const ONCE = { attempts: 1 };
    const run = async (call: (outcome: string | Error) => Promise<unknown>, outcomes: string) => {
      for (const outcome of outcomes) await call(outcome === "F" ? status(500) : "ok");
    };

    it("opens once more than half of the last attempts failed, from five on, and then sends nothing", async () => {
      const { call, starts } = remote(ONCE);
      await run(call, "FFFF");
      expect(starts).toHaveLength(4);
      await run(call, "F");

      await expect(call("ok")).resolves.toBeInstanceOf(BrokenCircuitError);
      expect(starts).toHaveLength(5);
    });

    it("stays closed while half of them fail, and looks at the last 20 only", async () => {
      const { call } = remote(ONCE);
      await run(call, "SF".repeat(15));
      await expect(call("ok")).resolves.toBe("ok");

      const { call: worse } = remote(ONCE);
      await run(worse, "SF".repeat(10));
      // The oldest success makes room for one more failure: 11 of 20.
      await run(worse, "F");
      await expect(worse("ok")).resolves.toBeInstanceOf(BrokenCircuitError);
    });

    it("counts every attempt of a call, and does not repeat a call the open circuit refuses", async () => {
      const { call, starts } = remote();
      await ended(call(status(500)));
      await expect(ended(call(status(500)))).resolves.toBeInstanceOf(BrokenCircuitError);
      expect(starts).toHaveLength(5);
    });

    it("does not count a refusal of the request or of a cached token", async () => {
      const { call } = remote(ONCE);
      for (const error of [400, 401, 403, 404, 409, 422].map((code) => status(code))) await call(error);
      for (let n = 0; n < 6; n += 1) await call(new FailedCall("INVALID_ARGUMENT", false));
      for (let n = 0; n < 6; n += 1) await call(new StaleToken());
      await expect(call("ok")).resolves.toBe("ok");
    });

    it("lets two trial calls through after 10 s: both must pass", async () => {
      const { call, starts } = remote(ONCE);
      await run(call, "FFFFF");
      await vi.advanceTimersByTimeAsync(10 * SECOND - 1);
      await expect(call("ok")).resolves.toBeInstanceOf(BrokenCircuitError);
      await vi.advanceTimersByTimeAsync(1);

      await run(call, "SS");
      // Closed, with a clean slate: a few failures do not open it again.
      await run(call, "FF");
      await expect(call("ok")).resolves.toBe("ok");
      expect(starts).toHaveLength(10);
    });

    it("opens again for 10 s when a trial fails, also the second one", async () => {
      const { call } = remote(ONCE);
      await run(call, "FFFFF");
      for (const trials of ["F", "SF"]) {
        await vi.advanceTimersByTimeAsync(10 * SECOND);
        await run(call, trials);
        await expect(call("ok"), trials).resolves.toBeInstanceOf(BrokenCircuitError);
      }
    });
  });

  describe("limit on calls at the same time", () => {
    it("refuses the twenty-first at once, without an attempt or a retry, and takes calls again when one has ended", async () => {
      const { call, starts } = remote();
      const running = Array.from({ length: 20 }, () => call("slow"));

      await expect(call("ok")).resolves.toBeInstanceOf(BulkheadRejectedError);
      expect(starts).toHaveLength(20);

      await vi.advanceTimersByTimeAsync(2 * SECOND);
      await expect(Promise.all(running)).resolves.toEqual(Array.from({ length: 20 }, () => "slow"));
      await expect(call("ok")).resolves.toBe("ok");
      expect(starts).toHaveLength(21);
    });

    it("keeps a call's place while it waits for its next attempt", async () => {
      const { call } = remote({ maxConcurrent: 1 });
      const waiting = call(status(429, 5), "ok");
      await vi.advanceTimersByTimeAsync(4 * SECOND);
      await expect(call("ok")).resolves.toBeInstanceOf(BulkheadRejectedError);
      await expect(ended(waiting)).resolves.toBe("ok");
    });

    it("tells the circuit nothing: refusals neither open it nor close it while it is half open", async () => {
      const { call } = remote({ attempts: 1, maxConcurrent: 1 });
      const slow = call("hang");
      for (let n = 0; n < 10; n += 1) await expect(call("ok")).resolves.toBeInstanceOf(BulkheadRejectedError);
      await ended(slow);
      await expect(call("ok")).resolves.toBe("ok");

      for (let n = 0; n < 5; n += 1) await call(status(500));
      await vi.advanceTimersByTimeAsync(10 * SECOND);
      const trial = call("hang");
      for (let n = 0; n < 3; n += 1) await call("ok");
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      await expect(trial).resolves.toBeInstanceOf(TaskCancelledError);
      await expect(call("ok")).resolves.toBeInstanceOf(BrokenCircuitError);
    });
  });
});

describe("Retry-After", () => {
  const NOW = Date.parse("2026-12-01T10:00:00Z");
  it.each([
    ["seconds", "120", 120_000],
    ["zero", "0", 0],
    ["a date", "Tue, 01 Dec 2026 10:00:30 GMT", 30_000],
    ["a date in the past", "Tue, 01 Dec 2026 09:00:00 GMT", 0],
    ["a negative number", "-1", null],
    ["a fraction", "1.5", null],
    ["words", "Later, please", null],
    ["nothing", "", null],
  ])("is read from %s", (_case, value, expected) => {
    expect(retryAfterMs(new Headers({ "retry-after": value }), NOW)).toBe(expected);
  });

  it("comes with the error of an answer the call does not take, with or without a problem body", async () => {
    expect(retryAfterMs(new Headers())).toBeNull();
    const headers = { "retry-after": "7" };
    await expect(unexpectedStatus(new Response("busy", { status: 503, headers }))).resolves.toMatchObject({ status: 503, code: null, retryAfterMs: 7000 });
    await expect(unexpectedStatus(Response.json({ code: "rate_limited" }, { status: 429, headers }))).resolves.toMatchObject({ status: 429, code: "rate_limited", retryAfterMs: 7000 });
  });
});
