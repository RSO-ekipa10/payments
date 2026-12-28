import { trace } from "@opentelemetry/api";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { randomIds } from "../../src/adapters/system.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { RecordingLogger, TENANT_A, TENANT_B, createCore, tenantCaller } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test". The spans of a real pool on a real server.

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let traces: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
const logger = new RecordingLogger();

/** A pool as src/main.ts makes it. */
function tracedPool(max: number): pg.Pool {
  const made = createPool(container.getConnectionUri(), max);
  made.on("error", () => undefined);
  traceDatabase(made);
  return made;
}

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("payments").start();
  pool = tracedPool(8);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  for (const tenant of [TENANT_A, TENANT_B]) await store.transaction((r) => r.tenants.provision(tenant, new Date()));
});
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});
beforeEach(async () => {
  await pool.query("TRUNCATE shared.outbox");
  traces = await startTraceStore();
  tracing = await startTracing({ service: "payments", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
});
afterEach(async () => {
  await tracing.stop();
  await traces.close();
});

const names = () => traces.spans().map(({ name }) => name);
const depsOver = () => {
  const core = createCore();
  return { ...core.deps, provider: core.provider, store, ids: randomIds };
};
const inTenant = (...statements: string[]) => ["pool.connect", "BEGIN", "SELECT shared.tenant_registry", "SELECT set_config", ...statements, "COMMIT"];

describe("the database work of a request", () => {
  it("has a span for each statement and for the wait for a connection, in order, all children of the request's", async () => {
    await inSpan("request", {}, () => createDeposit(depsOver(), tenantCaller("private-user"), { idempotencyKey: "private-key", amount: 987_654 }));
    await tracing.stop();

    // The request counts the open deposits and those of the last hour under a lock and stores the new one, and later the
    // session the provider made for it.
    expect(names()).toEqual([...inTenant("SELECT deposits", "SELECT pg_advisory_xact_lock", "SELECT deposits", "SELECT deposits", "INSERT deposits"), ...inTenant("SELECT deposits", "UPDATE deposits"), "request"]);
    const spans = traces.spans();
    const request = spans.at(-1);
    expect(new Set(spans.slice(0, -1).map(({ traceId, parentSpanId }) => `${traceId} ${parentSpanId}`))).toEqual(new Set([`${request?.traceId} ${request?.spanId}`]));
    expect(spans.find(({ name }) => name === "INSERT deposits")).toMatchObject({
      kind: "client",
      failed: false,
      attributes: { "db.system.name": "postgresql", "db.operation.name": "INSERT", "db.collection.name": "deposits" },
    });
    expect(traces.raw()).not.toMatch(/private|98765|WHERE|VALUES|\$1/i);
  });

  it("names the statements of a new tenant's schema without a word of the migrations' text", async () => {
    await inSpan("event", {}, () => store.transaction((r) => r.tenants.provision("018f3c1e-7a00-7000-8000-0000000000cc", new Date())));
    await tracing.stop();

    expect(new Set(names())).toEqual(
      new Set(["pool.connect", "BEGIN", "SET", "SELECT pg_advisory_xact_lock", "CREATE", "SELECT", "SELECT current_setting", "SELECT set_config", "ALTER", "INSERT", "INSERT shared.tenant_registry", "COMMIT", "event"]),
    );
    expect(traces.raw()).not.toMatch(/deposits|0000000000cc/);
  });

  it("has the server's code for a statement that failed, and not its message", async () => {
    const readsNoUuid = inSpan("request", {}, () => pool.query("SELECT * FROM shared.tenant_registry WHERE tenant_id = $1", ["private-input"]));
    await expect(readsNoUuid).rejects.toThrow("private-input");
    await tracing.stop();

    expect(traces.spans()).toEqual([
      expect.objectContaining({ name: "SELECT shared.tenant_registry", failed: true, attributes: expect.objectContaining({ "error.type": "22P02" }) }),
      expect.objectContaining({ name: "request", failed: true, attributes: { "error.type": "22P02" } }),
    ]);
    expect(traces.raw()).not.toContain("private");
  });

  it("stays with its own request when several wait for the one connection of the pool", async () => {
    const single = tracedPool(1);
    const requests = ["a", "b", "c", "d"].map((name) =>
      inSpan(`request ${name}`, {}, async () => {
        await single.query("SELECT pg_sleep(0.02)");
        const client = await single.connect();
        await client.query("SELECT pg_sleep(0.01)").finally(() => client.release());
        await single.query("SELECT * FROM shared.tenant_registry");
      }),
    );
    await Promise.all(requests).finally(() => single.end());
    await tracing.stop();

    const spans = traces.spans();
    const parents = spans.filter(({ name }) => name.startsWith("request"));
    expect(parents).toHaveLength(4);
    for (const { spanId, traceId } of parents) {
      const children = spans.filter(({ parentSpanId }) => parentSpanId === spanId);
      expect(children.map(({ name }) => name)).toEqual(["SELECT pg_sleep", "pool.connect", "SELECT pg_sleep", "SELECT shared.tenant_registry"]);
      expect(new Set(children.map((child) => child.traceId))).toEqual(new Set([traceId]));
    }
  });

  it("is not where a connection reports its end, although the request opened it", async () => {
    const single = tracedPool(1);
    const reported = new Promise((resolve) => single.on("error", () => resolve(trace.getActiveSpan() ?? "no span")));
    const { rows } = await inSpan("request", {}, () => single.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"));

    await pool.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);

    await expect(reported).resolves.toBe("no span");
    await single.end();
  });

  it("has none outside a trace, as in the polls of the relay and of the jobs", async () => {
    const deps = depsOver();
    await store.ping();
    await store.transaction(({ outbox }) => outbox.claimBatch(10));
    await store.tenantTransaction(TENANT_A, (r) => r.deposits.claimDue(deps.clock.now(), 10));
    await tracing.stop();

    expect(traces.spans()).toEqual([]);
  });
});

describe("an event in the outbox", () => {
  it("keeps the span of the work that wrote it, and is published in the same trace", async () => {
    const core = createCore();
    const deps = { ...depsOver(), provider: core.provider };
    const { deposit } = await createDeposit(deps, tenantCaller("user-1", TENANT_B), { idempotencyKey: "traced-event", amount: 2500 });
    const objectId = deposit.providerSessionId ?? "";
    core.provider.pay(objectId);
    await inSpan("webhook", {}, () => handleProviderEvent(deps, { id: "evt_traced", type: "t", objectKind: "checkout_session", objectId, correlationId: "corr" }));
    const relay = new OutboxRelay({ store, publisher: core.publisher, clock: core.clock, logger, pollMs: 10 });
    await expect(relay.runOnce()).resolves.toEqual({ published: 1, failed: false });
    await tracing.stop();

    const webhook = traces.spans().find(({ name }) => name === "webhook");
    const { rows } = await pool.query<{ traceparent: string }>("SELECT traceparent FROM shared.outbox");
    expect(rows).toEqual([{ traceparent: `00-${webhook?.traceId}-${webhook?.spanId}-01` }]);
    const [publishing] = traces.spans().filter(({ kind }) => kind === "producer");
    expect(publishing).toMatchObject({ traceId: webhook?.traceId, parentSpanId: webhook?.spanId });
    expect(core.publisher.published.map(({ headers }) => headers)).toEqual([{ traceparent: `00-${publishing?.traceId}-${publishing?.spanId}-01` }]);
  });
});
