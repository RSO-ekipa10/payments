import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { randomIds } from "../../src/adapters/system.js";
import { succeedDeposit } from "../../src/domain/deposit.js";
import { markDebited, markPaidOut } from "../../src/domain/withdrawal.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { PAYOUT_POLL_MS, checkDeposits, sendPayouts } from "../../src/usecases/jobs.js";
import type { PaymentsDeps, TenantRepositories } from "../../src/usecases/ports.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { RecordingLogger, createCore, tenantCaller } from "../support/harness.js";
import { eventAbout } from "../support/saga.js";

// The webhook, the jobs and the request can all end the same payment. Whoever comes second must read the row as the first
// one left it: with the state from before, it would write the event twice, or a rejection over credits that are taken.

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let core: ReturnType<typeof createCore>;
let deps: PaymentsDeps;
/** One for each test: the provider in memory begins its ids anew every time. */
let tenant: string;
let tenants = 10;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("payments").start();
  pool = createPool(container.getConnectionUri(), 8);
  const logger = new RecordingLogger();
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  core = createCore();
  deps = { ...core.deps, store, ids: randomIds };
  tenant = `018f3c1e-7a00-7000-8000-0000000000${(tenants += 1)}`;
  await store.transaction((repos) => repos.tenants.provision(tenant, core.clock.now()));
});

async function waitingForLocks(): Promise<number> {
  const { rows } = await pool.query<{ waiting: number }>("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock'");
  return rows[0]?.waiting ?? 0;
}

/**
 * Runs `work`. As soon as it asks the other side (`ask` hands over that moment), another transaction makes `change` and
 * keeps the row until `work` waits for it.
 */
async function overtaken<T>(ask: (moment: () => Promise<void>) => void, change: (repos: TenantRepositories) => Promise<void>, work: () => Promise<T>): Promise<T> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  let other: Promise<void> | undefined;
  ask(async () => {
    if (other !== undefined) return;
    await new Promise<void>((changed, failed) => {
      other = store.tenantTransaction(tenant, async (repos) => {
        await change(repos);
        changed();
        await released;
      });
      other.catch(failed);
    });
  });
  const result = work();
  while ((await waitingForLocks()) === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  return result;
}

const events = async (id: string) => (await pool.query("SELECT 1 FROM shared.outbox WHERE aggregate_id = $1", [id])).rowCount;

describe("a deposit that another transaction settles at the same moment", () => {
  async function paidDeposit() {
    const { deposit } = await createDeposit(deps, tenantCaller("user-1", tenant), { idempotencyKey: "k", amount: 500 });
    core.provider.pay(deposit.providerSessionId!);
    const settle = async (repos: TenantRepositories) => repos.deposits.save(succeedDeposit((await repos.deposits.get(deposit.id))!, core.clock.now()));
    const ask = (moment: () => Promise<void>) => {
      const read = core.provider.getCheckoutSession.bind(core.provider);
      core.provider.getCheckoutSession = async (id) => {
        const session = await read(id);
        await moment();
        return session;
      };
    };
    return { deposit, settle, ask };
  }

  it("is left alone by the job", async () => {
    const { deposit, settle, ask } = await paidDeposit();
    core.clock.advanceMs(60_000);
    await overtaken(ask, settle, () => checkDeposits(deps, 20));
    expect(await events(deposit.id)).toBe(0);
  });

  it("is left alone by the webhook", async () => {
    const { deposit, settle, ask } = await paidDeposit();
    await expect(overtaken(ask, settle, () => handleProviderEvent(deps, eventAbout("checkout_session", deposit.providerSessionId!)))).resolves.toBe("ignored");
    expect(await events(deposit.id)).toBe(0);
  });
});

describe("a withdrawal that another transaction takes further at the same moment", () => {
  const withdraw = () => requestWithdrawal(deps, tenantCaller("user-1", tenant), { idempotencyKey: "k", amount: 10 });
  const stored = (id: string) => store.tenantTransaction(tenant, (repos) => repos.withdrawals.get(id));

  async function payoutOnItsWay() {
    const { withdrawal } = await withdraw();
    await sendPayouts(deps, 20);
    core.provider.settlePayouts();
    const settle = async (repos: TenantRepositories) => repos.withdrawals.save(markPaidOut((await repos.withdrawals.get(withdrawal.id))!, core.clock.now()));
    const ask = (moment: () => Promise<void>) => {
      const read = core.provider.getPayout.bind(core.provider);
      core.provider.getPayout = async (id) => {
        const payout = await read(id);
        await moment();
        return payout;
      };
    };
    return { withdrawal, settle, ask };
  }

  it("is left alone by the payout job", async () => {
    const { withdrawal, settle, ask } = await payoutOnItsWay();
    core.clock.advanceMs(PAYOUT_POLL_MS);
    await overtaken(ask, settle, () => sendPayouts(deps, 20));
    expect(await events(withdrawal.id)).toBe(0);
  });

  it("is left alone by the webhook", async () => {
    const { withdrawal, settle, ask } = await payoutOnItsWay();
    const { providerPayoutId } = (await stored(withdrawal.id))!;
    await expect(overtaken(ask, settle, () => handleProviderEvent(deps, eventAbout("payout", providerPayoutId!)))).resolves.toBe("ignored");
    expect(await events(withdrawal.id)).toBe(0);
  });

  it("is not rejected by the request once its credits are taken", async () => {
    let id = "";
    const debit = core.trading.debit.bind(core.trading);
    core.trading.answerNext({ kind: "insufficient" });
    const ask = (moment: () => Promise<void>) => {
      core.trading.debit = async (request) => {
        id = request.withdrawalId;
        const outcome = await debit(request);
        await moment();
        return outcome;
      };
    };
    const take = async (repos: TenantRepositories) => repos.withdrawals.save(markDebited((await repos.withdrawals.get(id))!, core.clock.now()));

    await expect(overtaken(ask, take, withdraw)).resolves.toMatchObject({ withdrawal: { status: "debited" } });
    await expect(stored(id)).resolves.toMatchObject({ status: "debited", reason: null });
  });
});

it("hands the outbox to one relay at a time, or a tenant's events could overtake each other", async () => {
  for (const n of [1, 2]) {
    const { deposit } = await createDeposit(deps, tenantCaller(`user-${n}`, tenant), { idempotencyKey: "k", amount: 500 });
    core.provider.pay(deposit.providerSessionId!);
    await handleProviderEvent(deps, eventAbout("checkout_session", deposit.providerSessionId!));
  }

  await store.transaction(async (first) => {
    expect(await first.outbox.claimBatch(1)).toHaveLength(1);
    await expect(store.transaction((second) => second.outbox.claimBatch(10))).resolves.toEqual([]);
  });
  await expect(store.transaction((next) => next.outbox.claimBatch(10))).resolves.toHaveLength(2);
});
