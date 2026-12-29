import { afterEach, describe, expect, it, vi } from "vitest";
import { PollingLoop, atMostEvery } from "../../src/adapters/polling-loop.js";
import type { PassResult, PollingLoopOptions } from "../../src/adapters/polling-loop.js";
import { eventually } from "../support/eventually.js";
import { RecordingLogger } from "../support/harness.js";

/** A loop whose passes answer `results` in turn, then "idle"; it records when each pass started. */
function scripted(results: (PassResult | Error)[], options: Partial<PollingLoopOptions> = {}) {
  const logger = new RecordingLogger();
  const startedAt: number[] = [];
  const loop = new PollingLoop({
    name: "test loop",
    logger,
    pollMs: 60_000,
    maxBackoffMs: 40,
    pass: () => {
      startedAt.push(Date.now());
      const next = results.shift() ?? "idle";
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    ...options,
  });
  return { loop, logger, startedAt };
}

describe("PollingLoop", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("passes again at once while there is more, and waits pollMs once idle", async () => {
    const { loop, startedAt } = scripted(["more", "more", "idle"]);

    loop.start();
    await eventually(() => startedAt.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await loop.stop();

    expect(startedAt).toHaveLength(3);
  });

  it("backs off after failures, logs each, and goes on", async () => {
    const { loop, logger, startedAt } = scripted([new Error("database is down"), "failed", "idle"], { pollMs: 5 });

    loop.start();
    await eventually(() => startedAt.length === 3);
    await loop.stop();

    expect(logger.lines.filter((line) => line.level === "error")).toEqual([expect.objectContaining({ fields: expect.objectContaining({ loop: "test loop" }) })]);
    // At least half of 10 ms and then of 20.
    expect(startedAt[2]! - startedAt[0]!).toBeGreaterThanOrEqual(5 + 10 - 2);
  });

  it.each([
    [1, [0, 200, 600, 1400, 2400, 3400]],
    [0, [0, 100, 300, 700, 1200, 1700]],
  ])("doubles the pause up to the longest one, shortened by up to half at random (%i)", async (random, expected) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(random);
    const begin = Date.now();
    const { loop, startedAt } = scripted(Array.from({ length: 6 }, () => "failed" as const), { pollMs: 100, maxBackoffMs: 1000 });

    loop.start();
    await vi.advanceTimersByTimeAsync(expected.at(-1) ?? 0);
    await loop.stop();

    expect(startedAt.map((at) => at - begin)).toEqual(expected);
  });

  it("runs the cleanup after each pass, and only warns when it fails", async () => {
    let cleanups = 0;
    const { loop, logger } = scripted(["more"], {
      afterPass: () => {
        cleanups += 1;
        return Promise.reject(new Error("purge failed"));
      },
    });

    loop.start();
    await eventually(() => cleanups === 2);
    await loop.stop();

    expect(logger.lines.filter((line) => line.level === "warn")).toHaveLength(2);
  });

  it("stops in the middle of a long wait, can be started once only at a time, and again after a stop", async () => {
    const { loop, startedAt } = scripted([]);
    loop.start();
    loop.start();
    await eventually(() => startedAt.length === 1);

    await loop.stop();

    loop.start();
    await eventually(() => startedAt.length === 2);
    await loop.stop();
    await loop.stop();
  });
});

describe("atMostEvery", () => {
  it("runs at once, then not again within the interval, a failed run included", async () => {
    let now = 0;
    let runs = 0;
    const work = atMostEvery(1000, () => now, () => {
      runs += 1;
      return runs === 1 ? Promise.reject(new Error("down")) : Promise.resolve(runs);
    });

    await expect(work()).rejects.toThrow("down");
    now = 999;
    await expect(work()).resolves.toBe(0);
    now = 1000;
    await expect(work()).resolves.toBe(2);
  });

  it("waits the interval before the first run when that is to come later", async () => {
    let now = 5000;
    const work = atMostEvery(1000, () => now, () => Promise.resolve(7), "later");

    now = 5999;
    await expect(work()).resolves.toBe(0);
    now = 6000;
    await expect(work()).resolves.toBe(7);
  });
});
