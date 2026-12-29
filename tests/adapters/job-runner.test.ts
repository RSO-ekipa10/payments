import { describe, expect, it } from "vitest";
import { JobRunner } from "../../src/adapters/jobs/job-runner.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { eventually } from "../support/eventually.js";
import { tenantCaller } from "../support/harness.js";
import { setupSaga } from "../support/saga.js";

const DAY = 24 * 3_600_000;

describe("JobRunner", () => {
  it("runs every job once per pass", async () => {
    const saga = await setupSaga();
    await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 100 });
    saga.clock.advanceMs(60_000);

    expect(await new JobRunner({ deps: saga.deps, pollMs: 10 }).runOnce()).toEqual({ deposits: 1, debits: 0, payouts: 0 });
  });

  it("settles due work in the background and stops while it waits", async () => {
    const saga = await setupSaga();
    const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 100 });
    saga.provider.pay(deposit.providerSessionId!);
    saga.clock.advanceMs(60_000);
    const runner = new JobRunner({ deps: saga.deps, pollMs: 60_000 });

    runner.start();
    await eventually(() => saga.deposits()[0]?.status === "succeeded");
    await runner.stop();
  });

  it("deletes ids past the retention at most once per interval, and keeps the recent ones", async () => {
    const saga = await setupSaga();
    const markOld = (id: string) =>
      saga.store.transaction(async (repos) => {
        await repos.inbox.markProcessed("consumer", { id, type: "t" }, saga.clock.now());
        await repos.providerEvents.markReceived({ id, type: "t", objectId: "o" }, saga.clock.now());
      });
    await markOld("old");
    saga.clock.advanceMs(3 * DAY);
    await markOld("recent");
    const runner = new JobRunner({ deps: saga.deps, pollMs: 10, retentionMs: 2 * DAY, purgeEveryMs: 3_600_000 });

    expect(await runner.purgeIfDue()).toBe(2);
    expect(await runner.purgeIfDue()).toBe(0);
    expect(saga.inbox().map((row) => row.id)).toEqual(["recent"]);
    expect(saga.providerEvents().map((row) => row.id)).toEqual(["recent"]);
  });

  it("looks for withdrawals that wait too long ten minutes after the start and then once a day, again soon after a failed look", async () => {
    const saga = await setupSaga();
    const { withdrawal } = await requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 100 });
    saga.settings.payoutsFail = true;
    const calls = () => saga.logger.lines.filter((line) => line.message?.startsWith("A failed withdrawal was never refunded"));
    const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
    await new JobRunner({ deps: saga.deps, pollMs: 1 }).runOnce();
    saga.clock.advanceMs(2 * 3_600_000);
    const runner = new JobRunner({ deps: saga.deps, pollMs: 1 });
    const { tenants } = saga.store.repositories;
    const list = tenants.list.bind(tenants);

    runner.start();
    await pause();
    expect(calls()).toEqual([]);
    tenants.list = () => Promise.reject(new Error("down"));
    saga.clock.advanceMs(600_000);
    await eventually(() => saga.logger.lines.some((line) => line.message?.includes("could not clean up after a pass")));
    tenants.list = list;
    await pause();
    expect(calls()).toEqual([]);
    saga.clock.advanceMs(600_000);
    await eventually(() => calls().length === 1);
    saga.clock.advanceMs(600_000);
    await pause();
    expect(calls()).toEqual([expect.objectContaining({ level: "error", fields: expect.objectContaining({ needsPerson: true, withdrawalId: withdrawal.id }) })]);
    saga.clock.advanceMs(DAY);
    await eventually(() => calls().length === 2);
    await runner.stop();
  });

  it("keeps the ids for the default stream's age and a day more, unless told otherwise", async () => {
    const saga = await setupSaga();
    await saga.store.transaction((repos) => repos.inbox.markProcessed("consumer", { id: "e", type: "t" }, saga.clock.now()));
    saga.clock.advanceMs(31 * DAY);

    expect(await new JobRunner({ deps: saga.deps, pollMs: 10 }).purgeIfDue()).toBe(0);
    saga.clock.advanceMs(1);
    expect(await new JobRunner({ deps: saga.deps, pollMs: 10 }).purgeIfDue()).toBe(1);
  });
});
