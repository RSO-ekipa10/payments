import { describe, expect, it } from "vitest";
import { withdrawalRefundedHandler } from "../../src/usecases/consumers.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { PaymentProviderRejected, PaymentProviderUnavailable } from "../../src/usecases/errors.js";
import { runDueWork } from "../../src/usecases/jobs.js";
import type { Store } from "../../src/usecases/ports.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, tenantCaller } from "../support/harness.js";
import { eventAbout, refunded, setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

// What becomes of a deposit or withdrawal counts once, whoever finds out and however often they say it.

const HOUR = 3_600_000;
const deposit = (saga: Saga, idempotencyKey = "k") => createDeposit(saga.deps, tenantCaller(), { idempotencyKey, amount: 500 });
const withdraw = (saga: Saga, idempotencyKey = "k") => requestWithdrawal(saga.deps, tenantCaller(), { idempotencyKey, amount: 400 });
/** Every job once, and again an hour later, when whatever they put off is due. */
async function jobs(saga: Saga, passes = 2) {
  for (let pass = 0; pass < passes; pass += 1) {
    saga.clock.advanceMs(HOUR);
    await runDueWork(saga.deps, 10);
  }
}

describe("the counted outcomes of deposits", () => {
  it("are started and paid, once for a repeated request and a webhook that comes again", async () => {
    const saga = await setupSaga();
    await deposit(saga);
    await deposit(saga);
    const session = saga.provider.sessions()[0]?.id ?? "";
    saga.provider.pay(session);
    const event = eventAbout("checkout_session", session);
    await handleProviderEvent(saga.deps, event);
    await handleProviderEvent(saga.deps, event);
    await handleProviderEvent(saga.deps, eventAbout("checkout_session", session));
    await jobs(saga);
    await deposit(saga);

    expect(saga.counters.counted).toEqual(["deposit started 500", "deposit paid 500"]);
  });

  it("are the same when two requests with one key race", async () => {
    const saga = await setupSaga();
    await Promise.all([deposit(saga), deposit(saga), deposit(saga)]);
    expect(saga.counters.counted).toEqual(["deposit started 500"]);
  });

  it.each([
    ["expired", "expire"],
    ["failed", "decline"],
  ] as const)("are %s when the job finds out without a webhook", async (outcome, act) => {
    const saga = await setupSaga();
    await deposit(saga);
    saga.provider[act](saga.provider.sessions()[0]?.id ?? "");
    await jobs(saga);

    expect(saga.counters.counted).toEqual(["deposit started 500", `deposit ${outcome} 500`]);
  });

  it("are failed when the provider was never reached, however often it was tried", async () => {
    const saga = await setupSaga();
    saga.provider.failNext(...Array.from({ length: 9 }, () => new PaymentProviderUnavailable("down")));
    await expect(deposit(saga)).rejects.toMatchObject({ code: "provider_unavailable" });
    await jobs(saga, 3);

    expect(saga.counters.counted).toEqual(["deposit started 500", "deposit failed 500"]);
  });
});

describe("the counted outcomes of withdrawals", () => {
  it("are requested and paid, once for a repeated request, debit, payout step and webhook", async () => {
    const saga = await setupSaga();
    saga.trading.loseNextAnswers(2);
    await withdraw(saga);
    await withdraw(saga);
    await jobs(saga, 3);
    saga.provider.settlePayouts();
    const event = eventAbout("payout", saga.provider.payouts()[0]?.id ?? "");
    await handleProviderEvent(saga.deps, event);
    await handleProviderEvent(saga.deps, event);
    await jobs(saga);
    await withdraw(saga);

    expect(saga.counters.counted).toEqual(["withdrawal requested 400", "withdrawal paid 400"]);
  });

  it.each([
    ["the user has too few credits", { kind: "insufficient" }],
    ["trading cannot be asked", { kind: "not_sent", reason: "circuit open" }],
  ] as const)("are rejected when %s, once for a repeat too", async (_case, outcome) => {
    const saga = await setupSaga();
    saga.trading.answerNext(outcome);
    await expect(withdraw(saga)).rejects.toThrow();
    await expect(withdraw(saga)).rejects.toThrow();
    await jobs(saga);

    expect(saga.counters.counted).toEqual(["withdrawal requested 400", "withdrawal rejected 400"]);
  });

  it("are rejected when the job gets the answer the request did not", async () => {
    const saga = await setupSaga();
    saga.trading.answerNext({ kind: "unknown", reason: "lost" }, { kind: "insufficient" });
    await withdraw(saga);
    await jobs(saga);

    expect(saga.counters.counted).toEqual(["withdrawal requested 400", "withdrawal rejected 400"]);
  });

  it("are refunded only when trading has given the credits back, once for an event that comes again", async () => {
    const saga = await setupSaga();
    await withdraw(saga);
    saga.provider.failNext(new PaymentProviderRejected(422, "invalid", "no such destination"));
    await jobs(saga);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "failed" });
    expect(saga.counters.counted).toEqual(["withdrawal requested 400"]);

    const event = refunded(saga.withdrawals()[0]?.id ?? "");
    await withdrawalRefundedHandler(saga.deps)(event);
    await withdrawalRefundedHandler(saga.deps)(event);
    await withdrawalRefundedHandler(saga.deps)({ ...event, id: "evt-refund-2" });

    expect(saga.counters.counted).toEqual(["withdrawal requested 400", "withdrawal refunded 400"]);
  });
});

describe("a transaction that does not commit", () => {
  /** The store, but the commit fails: the work was done and is lost. */
  const failingCommit = (store: Store): Store => ({
    repositories: store.repositories,
    transaction: (work) => store.transaction(work),
    ping: () => store.ping(),
    tenantTransaction: (tenantId, work) =>
      store.tenantTransaction(tenantId, async (repos) => {
        await work(repos);
        throw new Error("the commit failed");
      }),
  });

  it("counts nothing, and the next one that does counts as usual", async () => {
    const saga = await setupSaga();
    await deposit(saga, "before");
    const session = saga.provider.sessions()[0]?.id ?? "";
    saga.provider.pay(session);
    const deps = { ...saga.deps, store: failingCommit(saga.store) };

    await expect(createDeposit(deps, tenantCaller(), { idempotencyKey: "k", amount: 500 })).rejects.toThrow("the commit failed");
    await expect(requestWithdrawal(deps, tenantCaller(), { idempotencyKey: "k", amount: 400 })).rejects.toThrow("the commit failed");
    await expect(handleProviderEvent(deps, eventAbout("checkout_session", session))).rejects.toThrow("the commit failed");
    expect(saga.counters.counted).toEqual(["deposit started 500"]);
    expect(saga.deposits(TENANT_A)).toEqual([expect.objectContaining({ status: "pending" })]);

    await handleProviderEvent(saga.deps, eventAbout("checkout_session", session));
    expect(saga.counters.counted).toEqual(["deposit started 500", "deposit paid 500"]);
  });
});
