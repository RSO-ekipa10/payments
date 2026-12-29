import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { runMigrations, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { PURGE_BATCH } from "../../src/adapters/postgres/postgres-repositories.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { attachCheckoutSession, failDeposit, newDeposit, succeedDeposit } from "../../src/domain/deposit.js";
import type { Deposit } from "../../src/domain/deposit.js";
import { attachPayout, failWithdrawal, markDebited, markPayoutRequested, markRefunded, newWithdrawal, recordDebitAttempt, rejectWithdrawal } from "../../src/domain/withdrawal.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { RecordingLogger, TENANT_A, TENANT_B, tenantCaller } from "../support/harness.js";
import { parseSamples } from "../support/metrics.js";
import { setupSaga } from "../support/saga.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test".

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
const logger = new RecordingLogger();
const NOW = new Date("2026-11-01T10:00:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const id = (n: number) => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("payments").start();
  pool = createPool(container.getConnectionUri(), 8);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  for (const tenant of [TENANT_A, TENANT_B]) await store.transaction((r) => r.tenants.provision(tenant, NOW));
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

const deposit = (n: number, fields: { tenantId?: string; userId?: string; key?: string; now?: Date } = {}): Deposit =>
  newDeposit({
    id: id(n),
    tenantId: fields.tenantId ?? TENANT_A,
    userId: fields.userId ?? "user-1",
    amount: 500,
    idempotencyKey: fields.key ?? `key-${n}`,
    requestHash: "hash",
    correlationId: "corr-1",
    now: fields.now ?? NOW,
  });

describe("tenant schemas", () => {
  it("are listed once provisioned; an unknown tenant is not ready and a malformed id is refused", async () => {
    await expect(store.repositories.tenants.list()).resolves.toEqual([TENANT_A, TENANT_B]);
    await expect(store.tenantTransaction("018f3c1e-7a00-7000-8000-0000000000cc", () => Promise.resolve())).rejects.toBeInstanceOf(TenantNotReady);
    await expect(store.tenantTransaction(`${TENANT_A}'; --`, () => Promise.resolve())).rejects.toThrow("UUID");
  });

  it("set the search path for the transaction only: the pooled connections stay clean", async () => {
    await store.tenantTransaction(TENANT_A, (r) => r.deposits.findByIdempotencyKey("nobody", "none"));
    const paths = await Promise.all(Array.from({ length: 8 }, () => pool.query<{ search_path: string }>("SHOW search_path")));
    expect(new Set(paths.map((result) => result.rows[0]?.search_path))).toEqual(new Set(['"$user", public']));
  });

  it("are provisioned harmlessly twice, and a failing transaction leaves no schema, no registry row and no inbox record", async () => {
    await store.transaction((r) => r.tenants.provision(TENANT_A, NOW));
    const fresh = "018f3c1e-7a00-7000-8000-0000000000dd";
    await expect(
      store.transaction(async (r) => {
        await r.inbox.markProcessed("tenant-created", { id: "evt-dd", type: "t" }, NOW);
        await r.tenants.provision(fresh, NOW);
        throw new Error("the commit never comes");
      }),
    ).rejects.toThrow("the commit never comes");

    await expect(store.repositories.tenants.exists(fresh)).resolves.toBe(false);
    expect((await pool.query("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [tenantSchemaName(fresh)])).rows).toHaveLength(0);
    expect((await pool.query("SELECT 1 FROM shared.inbox WHERE event_id = 'evt-dd'")).rows).toHaveLength(0);
  });
});

describe("inbox and provider events", () => {
  it("record an id once, and purge what is older than the cutoff", async () => {
    const { inbox, providerEvents } = store.repositories;
    await expect(inbox.markProcessed("c", { id: "e-1", type: "t" }, NOW)).resolves.toBe(true);
    await expect(inbox.markProcessed("c", { id: "e-1", type: "t" }, NOW)).resolves.toBe(false);
    await expect(providerEvents.markReceived({ id: "evt_1", type: "payout.paid", objectId: "po_1" }, NOW)).resolves.toBe(true);
    await expect(providerEvents.markReceived({ id: "evt_1", type: "payout.paid", objectId: "po_1" }, NOW)).resolves.toBe(false);

    await expect(inbox.purgeProcessed(minutes(1))).resolves.toBeGreaterThanOrEqual(1);
    await expect(providerEvents.purgeReceived(minutes(1))).resolves.toBe(1);
  });

  it("are written in the transaction of the change: a rollback forgets both", async () => {
    await expect(
      store.tenantTransaction(TENANT_A, async (r) => {
        await r.providerEvents.markReceived({ id: "evt_rolled_back", type: "checkout_session.completed", objectId: "cs_x" }, NOW);
        await r.deposits.insert(deposit(50));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    await expect(store.repositories.providerEvents.markReceived({ id: "evt_rolled_back", type: "t", objectId: "cs_x" }, NOW)).resolves.toBe(true);
    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.get(id(50)))).resolves.toBeNull();
  });
});

describe("deposits", () => {
  it("come back with every field and the tenant, and the same key is answered false", async () => {
    const created = deposit(1);
    await store.tenantTransaction(TENANT_A, async (r) => {
      expect(await r.deposits.insert(created)).toBe(true);
      expect(await r.deposits.insert(deposit(2, { key: "key-1" }))).toBe(false);
    });

    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.get(id(1)))).resolves.toEqual(created);
    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.findByIdempotencyKey("user-1", "key-1"))).resolves.toEqual(created);
    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.get("not-a-uuid"))).resolves.toBeNull();
  });

  it("save a checkout session and a success within the table's constraints; a row that is gone fails", async () => {
    await store.tenantTransaction(TENANT_A, async (r) => {
      await r.deposits.insert(deposit(3));
      const withSession = attachCheckoutSession(deposit(3), { id: "cs_3", url: "https://provider.example/checkout/cs_3" }, minutes(1));
      await r.deposits.save(succeedDeposit(withSession, minutes(2)));
      await expect(r.deposits.save(deposit(99))).rejects.toThrow("has no row");
    });

    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.get(id(3)))).resolves.toMatchObject({ status: "succeeded", providerSessionId: "cs_3", completedAt: minutes(2) });
  });

  it("are counted one request after the other, so that many at once cannot pass a limit together", async () => {
    const tenant = "018f3c1e-7a00-7000-8000-0000000000ee";
    await store.transaction((r) => r.tenants.provision(tenant, NOW));
    const counts = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        store.tenantTransaction(tenant, async (r) => {
          const open = await r.deposits.countOpen(n % 2 === 0 ? "even" : "odd");
          await r.deposits.insert(deposit(700 + n, { tenantId: tenant, userId: n % 2 === 0 ? "even" : "odd" }));
          return open;
        }),
      ),
    );
    expect(counts.map((open) => open.tenant).sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    await store.tenantTransaction(tenant, async (r) => {
      const first = await r.deposits.get(id(700), { forUpdate: true });
      await r.deposits.save(succeedDeposit(attachCheckoutSession(first!, { id: "cs_700", url: "https://provider.example/checkout/cs_700" }, NOW), NOW));
      expect(await r.deposits.countOpen("even")).toEqual({ user: 3, tenant: 7 });
    });
  });

  it("are counted by the day whatever became of them, and one request after the other", async () => {
    const tenant = "018f3c1e-7a00-7000-8000-0000000000ef";
    await store.transaction((r) => r.tenants.provision(tenant, NOW));
    await store.tenantTransaction(tenant, async (r) => {
      await r.deposits.insert(deposit(720, { tenantId: tenant, userId: "even", now: minutes(-24 * 60) }));
      await r.deposits.insert(deposit(721, { tenantId: tenant, userId: "odd", now: minutes(-50) }));
      const ended = attachCheckoutSession(deposit(721, { tenantId: tenant, userId: "odd", now: minutes(-50) }), { id: "cs_721", url: "https://provider.example/checkout/cs_721" }, NOW);
      await r.deposits.save(failDeposit(ended, "declined", NOW));
    });
    const next = (userId: string, perUser: number, perTenant: number) => store.tenantTransaction(tenant, (r) => r.deposits.nextPlace(userId, { perUser, perTenant }, NOW));
    const made = await Promise.all(
      Array.from({ length: 6 }, (_, n) =>
        store.tenantTransaction(tenant, async (r) => {
          if ((await r.deposits.nextPlace("even", { perUser: 3, perTenant: 500 }, NOW)).user !== null) return false;
          return r.deposits.insert(deposit(730 + n, { tenantId: tenant, userId: "even" }));
        }),
      ),
    );
    expect(made.filter(Boolean)).toHaveLength(3);
    // The one of a day ago no longer counts, the one of "odd" goes first.
    expect(await next("even", 3, 4)).toEqual({ user: minutes(24 * 60), tenant: minutes(24 * 60 - 50) });
    expect(await next("even", 4, 5)).toEqual({ user: null, tenant: null });
    expect(await next("nobody", 1, 3)).toEqual({ user: null, tenant: minutes(24 * 60) });
  });

  it("give a repeat that comes together with its first request the same deposit, also at the last free place", async () => {
    const tenant = "018f3c1e-7a00-7000-8000-0000000000f0";
    await store.transaction((r) => r.tenants.provision(tenant, NOW));
    const saga = await setupSaga();
    const deps = { ...saga.deps, store, openDeposits: { perUser: 1, perTenant: 200 } };
    for (let round = 0; round < 10; round += 1) {
      const caller = tenantCaller(`user-${round}`, tenant);
      const both = await Promise.all([1, 2].map(() => createDeposit(deps, caller, { idempotencyKey: "both", amount: 100 })));
      expect(new Set(both.map((result) => result.deposit.id)).size).toBe(1);
    }
  });

  it("keep tenants apart: the same id and key exist once in each tenant's schema", async () => {
    await store.tenantTransaction(TENANT_B, async (r) => {
      expect(await r.deposits.get(id(1))).toBeNull();
      expect(await r.deposits.insert(deposit(1, { tenantId: TENANT_B }))).toBe(true);
    });
    await expect(store.tenantTransaction(TENANT_B, (r) => r.deposits.get(id(1)))).resolves.toMatchObject({ tenantId: TENANT_B });
  });

  it("are claimed when due, oldest first, and a second transaction skips what the first holds", async () => {
    await store.tenantTransaction(TENANT_A, async (r) => {
      await r.deposits.insert(deposit(11, { key: "k11", now: minutes(10) }));
      await r.deposits.insert(deposit(12, { key: "k12" }));
    });
    const due = minutes(45);

    let first: string[] = [];
    let second: string[] = [];
    await store.tenantTransaction(TENANT_A, async (r) => {
      first = (await r.deposits.claimDue(due, 1)).map((row) => row.id);
      second = await store.tenantTransaction(TENANT_A, async (other) => (await other.deposits.claimDue(due, 10)).map((row) => row.id));
    });

    expect(first).toEqual([id(1)]);
    expect(second).not.toContain(id(1));
    expect(second).toEqual(expect.arrayContaining([id(12), id(11)]));
  });
});

describe("withdrawals", () => {
  it("follow the saga through the table's constraints and come back as they were saved", async () => {
    const requested = newWithdrawal({ id: id(21), tenantId: TENANT_A, userId: "user-1", amount: 300, idempotencyKey: "w-21", requestHash: "h", correlationId: "corr-1", now: NOW });
    const steps = [
      recordDebitAttempt(requested, { at: minutes(1), error: "trading timed out" }, NOW),
      markDebited(requested, minutes(2)),
    ];
    const debited = steps[1] ?? requested;
    const requestedPayout = markPayoutRequested(debited, minutes(5), minutes(3));
    const failed = failWithdrawal(attachPayout(requestedPayout, "po_21", minutes(4)), "declined", minutes(6));
    const refunded = markRefunded(failed, minutes(7));

    await store.tenantTransaction(TENANT_A, (r) => r.withdrawals.insert(requested));
    for (const state of [...steps, requestedPayout, failed, refunded]) {
      await store.tenantTransaction(TENANT_A, (r) => r.withdrawals.save(state));
      await expect(store.tenantTransaction(TENANT_A, (r) => r.withdrawals.get(id(21)))).resolves.toEqual(state);
    }
  });

  it("are claimed for the debit and for the payout separately", async () => {
    await store.tenantTransaction(TENANT_A, async (r) => {
      await r.withdrawals.insert(newWithdrawal({ id: id(31), tenantId: TENANT_A, userId: "u", amount: 10, idempotencyKey: "w-31", requestHash: "h", correlationId: "corr-1", now: NOW }));
      await r.withdrawals.insert(
        markDebited(newWithdrawal({ id: id(32), tenantId: TENANT_A, userId: "u", amount: 10, idempotencyKey: "w-32", requestHash: "h", correlationId: "corr-1", now: NOW }), NOW),
      );
    });

    await store.tenantTransaction(TENANT_A, async (r) => {
      expect((await r.withdrawals.claimDebitDue(minutes(1), 10)).map((row) => row.id)).toContain(id(31));
      expect((await r.withdrawals.claimPayoutDue(minutes(1), 10)).map((row) => row.id)).toEqual([id(32)]);
    });
  });

  it("that wait are found until they are refunded or paid, the oldest first", async () => {
    const tenant = "018f3c1e-7a00-7000-8000-0000000000f2";
    await store.transaction((r) => r.tenants.provision(tenant, NOW));
    const failed = (n: number, at: Date) =>
      failWithdrawal(markDebited(newWithdrawal({ id: id(n), tenantId: tenant, userId: "u", amount: 10, idempotencyKey: `w-${n}`, requestHash: "h", correlationId: "corr-1", now: NOW }), NOW), "declined", at);
    await store.tenantTransaction(tenant, async (r) => {
      await r.withdrawals.insert(failed(51, minutes(2)));
      await r.withdrawals.insert(failed(52, minutes(1)));
      await r.withdrawals.insert(failed(53, minutes(3)));
      const refunded = failed(54, minutes(1));
      await r.withdrawals.insert(refunded);
      await r.withdrawals.save(markRefunded(refunded, minutes(1)));
      const debited = (n: number, at: Date) =>
        markDebited(newWithdrawal({ id: id(n), tenantId: tenant, userId: "u", amount: 10, idempotencyKey: `w-${n}`, requestHash: "h", correlationId: "corr-1", now: at }), minutes(5));
      await r.withdrawals.insert(debited(55, minutes(-1)));
      await r.withdrawals.insert(debited(56, minutes(3)));
    });
    const found = (limit: number) => store.tenantTransaction(tenant, async (r) => (await r.withdrawals.listWaiting(minutes(3), limit)).map((row) => row.id));
    expect(await found(10)).toEqual([id(55), id(51), id(52)]);
    expect(await found(1)).toEqual([id(55)]);
  });

  it("count for a day, the rejected ones too, but for an hour when they could not be sent to trading", async () => {
    const tenant = "018f3c1e-7a00-7000-8000-0000000000f1";
    await store.transaction((r) => r.tenants.provision(tenant, NOW));
    const made = (n: number, now = NOW) => newWithdrawal({ id: id(n), tenantId: tenant, userId: "u", amount: 10, idempotencyKey: `w-${n}`, requestHash: "h", correlationId: "corr-1", now });
    await store.tenantTransaction(tenant, async (r) => {
      for (const n of [41, 42, 43]) await r.withdrawals.insert(made(n));
      for (const [n, at] of [[44, minutes(-20)], [45, minutes(-60)]] as const) await r.withdrawals.insert(rejectWithdrawal(made(n, at), "trading_unavailable", at));
      await r.withdrawals.save(rejectWithdrawal(made(42), "insufficient_credits", NOW));
      await r.withdrawals.save(markDebited(made(43), NOW));
    });
    const next = (perUser: number, perTenant: number) => store.tenantTransaction(tenant, (r) => r.withdrawals.nextPlace("u", { perUser, perTenant }, NOW));
    expect(await next(3, 4)).toEqual({ user: minutes(24 * 60), tenant: minutes(40) });
    expect(await next(5, 5)).toEqual({ user: null, tenant: null });
  });

  it("never let two tenants' transactions at once see each other's rows through a pooled connection", async () => {
    const insert = (tenant: string, n: number) =>
      store.tenantTransaction(tenant, (r) =>
        r.withdrawals.insert(newWithdrawal({ id: id(n), tenantId: tenant, userId: `owner-${tenant}`, amount: 10, idempotencyKey: `c-${n}`, requestHash: "h", correlationId: "corr-1", now: NOW })),
      );
    await Promise.all(Array.from({ length: 20 }, (_, n) => insert(n % 2 === 0 ? TENANT_A : TENANT_B, 100 + n)));

    for (const tenant of [TENANT_A, TENANT_B]) {
      const owners = await store.tenantTransaction(tenant, async (r) => {
        const rows = await Promise.all(Array.from({ length: 20 }, (_, n) => r.withdrawals.get(id(100 + n))));
        return new Set(rows.filter((row) => row !== null).map((row) => row.userId));
      });
      expect(owners).toEqual(new Set([`owner-${tenant}`]));
    }
  });
});

describe("the limits of the pool", () => {
  const LIMIT_MS = 300;
  let limited: pg.Pool;
  let limitedStore: PostgresStore;
  beforeAll(() => {
    limited = createPool(container.getConnectionUri(), 1, LIMIT_MS);
    limitedStore = new PostgresStore(limited, logger);
  });
  afterAll(() => limited?.end());

  const failureOf = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

  it("end a statement that waits for somebody else's row lock, and the connection goes on", async () => {
    await store.tenantTransaction(TENANT_A, (r) => r.deposits.insert(deposit(300)));
    const failure = await store.tenantTransaction(TENANT_A, async (r) => {
      await r.deposits.get(id(300), { forUpdate: true });
      return failureOf(limitedStore.tenantTransaction(TENANT_A, (waiting) => waiting.deposits.get(id(300), { forUpdate: true })));
    });

    expect(failure).toMatchObject({ code: "57014" });
    expect(databaseUnavailable(failure)).toBe(true);
    await expect(limitedStore.tenantTransaction(TENANT_A, (r) => r.deposits.get(id(300)))).resolves.toMatchObject({ id: id(300) });
  });

  it("do not count for a new tenant's schema while it waits for whoever migrates", async () => {
    const fresh = "018f3c1e-7a00-7000-8000-0000000000ee";
    const migrating = await pool.connect();
    await migrating.query("SELECT pg_advisory_lock(726001)");
    // Longer than the server's limit and pg's, which is a second more.
    const unlocked = new Promise((resolve) => setTimeout(resolve, LIMIT_MS + 1500)).then(() => migrating.query("SELECT pg_advisory_unlock(726001)")).finally(() => migrating.release());

    await limitedStore.transaction((r) => r.tenants.provision(fresh, NOW));
    await unlocked;

    await expect(limitedStore.repositories.tenants.exists(fresh)).resolves.toBe(true);
    expect((await limited.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows[0]?.statement_timeout).toBe(`${LIMIT_MS}ms`);
  });

  it("survive a session the server ends in the middle of a transaction", async () => {
    const failure = await failureOf(
      limitedStore.transaction(async (r) => {
        await r.inbox.markProcessed("c", { id: "e-ended", type: "t" }, NOW);
        await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction' AND pid <> pg_backend_pid()");
        await new Promise((resolve) => setTimeout(resolve, 100));
        return r.inbox.markProcessed("c", { id: "e-after", type: "t" }, NOW);
      }),
    );

    expect(databaseUnavailable(failure), String(failure)).toBe(true);
    await expect(limitedStore.repositories.inbox.markProcessed("c", { id: "e-ended", type: "t" }, NOW)).resolves.toBe(true);
  });

  it("leave a purge room for any number of rows, since it goes in batches", async () => {
    const old = PURGE_BATCH + 1;
    await pool.query("INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) SELECT 'many', n::text, 't', $2 FROM generate_series(1, $1::int) AS n", [old, minutes(-60)]);
    await store.repositories.inbox.markProcessed("many", { id: "newer", type: "t" }, NOW);

    await expect(limitedStore.repositories.inbox.purgeProcessed(minutes(-1))).resolves.toBe(old);
    await expect(store.repositories.inbox.markProcessed("many", { id: "newer", type: "t" }, NOW)).resolves.toBe(false);
  });
});

describe("the pool's gauges", () => {
  it("follow a real pool of one connection: held, waited for, idle again", async () => {
    const single = createPool(container.getConnectionUri(), 1);
    const { registry } = createMetrics({ tenantOf: () => null, version: "test", pool: single });
    const gauges = async () => {
      const samples = parseSamples(await registry.metrics());
      const valueOf = (name: string, state?: string) => samples.find((sample) => sample.name === name && sample.labels["state"] === state)?.value;
      return { total: valueOf("db_pool_connections", "total"), idle: valueOf("db_pool_connections", "idle"), waiting: valueOf("db_pool_waiting_clients") };
    };

    try {
      expect(await gauges()).toEqual({ total: 0, idle: 0, waiting: 0 });

      const held = await single.connect();
      expect(await gauges()).toEqual({ total: 1, idle: 0, waiting: 0 });

      // The readiness probe's ping, as a store on this pool sends it: with the only connection held, it queues.
      const queued = new PostgresStore(single, logger).ping();
      expect(await gauges()).toEqual({ total: 1, idle: 0, waiting: 1 });

      held.release();
      await queued;
      expect(await gauges()).toEqual({ total: 1, idle: 1, waiting: 0 });
    } finally {
      await single.end();
    }
  });
});

describe("exchange rates", () => {
  const rates = (usd: number, publishedAt: Date) => ({ rates: { USD: usd, GBP: 0.8731, CHF: 0.9318 }, publishedAt, nextAt: minutes(60) });

  it("keeps one row with the newest ones, also when an older answer comes last", async () => {
    const { exchangeRates } = store.repositories;
    await expect(exchangeRates.latest()).resolves.toBeNull();

    await exchangeRates.save(rates(1.1742, minutes(5)));
    await exchangeRates.save(rates(1.05, NOW));
    await expect(exchangeRates.latest()).resolves.toEqual(rates(1.1742, minutes(5)));
    await Promise.all([exchangeRates.save(rates(1.18, minutes(6))), exchangeRates.save(rates(1.18, minutes(6)))]);
    await expect(exchangeRates.latest()).resolves.toEqual(rates(1.18, minutes(6)));

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM shared.exchange_rates");
    expect(rows).toEqual([{ n: 1 }]);
  });
});
