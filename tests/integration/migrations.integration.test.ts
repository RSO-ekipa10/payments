import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { MIGRATIONS_DIRS, migrateTenantSchema, provisionTenantSchema, runMigrations, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { depositRepository, withdrawalRepository } from "../../src/adapters/postgres/postgres-repositories.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { RecordingLogger, createCore } from "../support/harness.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test".

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let tenantDir: string;
const logger = new RecordingLogger();
const NOW = new Date("2026-11-01T10:00:00.000Z");
const tenant = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("payments").start();
  pool = createPool(container.getConnectionUri(), 8);
  await runMigrations(pool, logger);
  // A tenant folder of its own, so a test can add a second file without touching the service's.
  tenantDir = await mkdtemp(join(tmpdir(), "payments-tenant-sql-"));
  await copyFile(fileURLToPath(new URL("001_init.sql", MIGRATIONS_DIRS.tenant)), join(tenantDir, "001_init.sql"));
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
  if (tenantDir) await rm(tenantDir, { recursive: true, force: true });
});

const count = async (sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows.length;
const schemaExists = (name: string) => count("SELECT 1 FROM information_schema.schemata WHERE schema_name = $1", [name]).then((n) => n === 1);
const tables = async (schema: string) =>
  (await pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name", [schema])).rows.map((row) => row.table_name);

/** Statements with one tenant's schema on the search path, as the tenant files and the store see it; rolled back unless `keep`. */
async function inTenant<T>(tenantId: string, work: (client: pg.PoolClient) => Promise<T>, keep = false): Promise<T> {
  const client = await pool.connect();
  let end = "ROLLBACK";
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL search_path TO "${tenantSchemaName(tenantId)}"`);
    const result = await work(client);
    if (keep) end = "COMMIT";
    return result;
  } finally {
    await client.query(end);
    client.release();
  }
}

/** Whether an INSERT of a deposit row with these columns changed would pass the table's constraints. */
async function depositAccepted(client: pg.PoolClient, change: Record<string, unknown>): Promise<boolean> {
  const row: Record<string, unknown> = {
    id: crypto.randomUUID(),
    user_id: "user-1",
    amount: 500,
    status: "pending",
    idempotency_key: `key-${crypto.randomUUID()}`,
    request_hash: "h",
    expires_at: NOW,
    next_check_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...change,
  };
  const columns = Object.keys(row);
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(`INSERT INTO deposits (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
    await client.query("RELEASE SAVEPOINT attempt");
    return true;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return false;
  }
}

async function withdrawalAccepted(client: pg.PoolClient, change: Record<string, unknown>): Promise<boolean> {
  const row: Record<string, unknown> = {
    id: crypto.randomUUID(),
    user_id: "user-1",
    amount: 500,
    status: "requested",
    idempotency_key: `key-${crypto.randomUUID()}`,
    request_hash: "h",
    next_debit_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...change,
  };
  const columns = Object.keys(row);
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(`INSERT INTO withdrawals (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
    await client.query("RELEASE SAVEPOINT attempt");
    return true;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return false;
  }
}

describe("the shared migrations", () => {
  it("make the shared tables and apply nothing on a second run", async () => {
    expect(await tables("shared")).toEqual(["exchange_rates", "inbox", "outbox", "provider_events", "schema_migrations", "tenant_registry"]);
    await expect(runMigrations(pool, logger)).resolves.toEqual({ shared: [], tenants: {} });
  });

  it("let the version before 002 go on writing events and starting, and publish what it wrote without a trace", async () => {
    await pool.query("CREATE DATABASE before_traces");
    const uri = new URL(container.getConnectionUri());
    uri.pathname = "/before_traces";
    const upgraded = createPool(uri.toString(), 2);
    const before = await mkdtemp(join(tmpdir(), "payments-shared-sql-"));
    try {
      await copyFile(fileURLToPath(new URL("001_init.sql", MIGRATIONS_DIRS.shared)), join(before, "001_init.sql"));
      const older = { ...MIGRATIONS_DIRS, shared: pathToFileURL(`${before}/`) };
      // The statement of that version.
      const write = (n: number) =>
        upgraded.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ($1, 'a', 'chance.payments.Probe', 'probe', $2::jsonb, $3)", [tenant(n), JSON.stringify({ n }), NOW]);

      await runMigrations(upgraded, logger, older);
      await write(1);
      await expect(runMigrations(upgraded, logger)).resolves.toMatchObject({ shared: ["002_outbox_traceparent.sql", "003_exchange_rates.sql", "004_outbox_purge_index.sql"] });
      await write(2);
      await expect(runMigrations(upgraded, logger, older)).resolves.toEqual({ shared: [], tenants: {} });

      const { publisher, clock } = createCore();
      const relay = new OutboxRelay({ store: new PostgresStore(upgraded, logger), publisher, clock, logger, pollMs: 10 });
      await expect(relay.runOnce()).resolves.toEqual({ published: 2, failed: false });
      expect(publisher.published.map(({ event, headers }) => ({ event, headers }))).toEqual([1, 2].map((n) => ({ event: { n }, headers: {} })));
    } finally {
      await upgraded.end();
      await rm(before, { recursive: true, force: true });
    }
  });

  it("leave a table alone that is in use for more than two seconds, let its writers through, and change it at the next try", async () => {
    await pool.query("CREATE DATABASE busy_table");
    const uri = new URL(container.getConnectionUri());
    uri.pathname = "/busy_table";
    const busy = createPool(uri.toString(), 3);
    const folder = await mkdtemp(join(tmpdir(), "payments-busy-"));
    try {
      await runMigrations(busy, logger);
      await writeFile(join(folder, "900_probe.sql"), "ALTER TABLE shared.outbox ADD COLUMN probe integer;\n");
      const newer = { shared: pathToFileURL(`${folder}/`), tenant: pathToFileURL(`${folder}/`) };
      const user = await busy.connect();
      try {
        // The version before, in the middle of its work.
        await user.query("BEGIN");
        await user.query("LOCK TABLE shared.outbox IN ROW EXCLUSIVE MODE");
        const refused = expect(runMigrations(busy, logger, newer)).rejects.toMatchObject({ code: "55P03" });
        await new Promise((resolve) => setTimeout(resolve, 500));
        // Behind the ALTER, and still within the limit of its statement.
        await busy.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ($1, 'a', 'chance.payments.Probe', 'probe', '{}', $2)", [tenant(1), NOW]);
        await refused;
        await user.query("COMMIT");
      } finally {
        user.release();
      }
      await expect(runMigrations(busy, logger, newer)).resolves.toEqual({ shared: ["900_probe.sql"], tenants: {} });
    } finally {
      await busy.end();
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("guard the registry: the schema name must be the one of the id", async () => {
    const id = tenant(90);
    const insert = (schema: string) => pool.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3)", [id, schema, NOW]);
    await expect(insert("tenant_other")).rejects.toThrow();
    await expect(insert(tenantSchemaName(tenant(91)))).rejects.toThrow("tenant_registry_schema_matches_id");
  });
});

describe("tenant schemas", () => {
  it("are made, migrated and registered by provisionTenantSchema, and a repeat changes nothing", async () => {
    const id = tenant(1);
    await expect(migrateTenantSchema(pool, id, NOW, logger)).resolves.toEqual(["001_init.sql", "002_correlation_id.sql", "003_traceparent.sql", "004_created_at_indexes.sql"]);
    await expect(migrateTenantSchema(pool, id, NOW, logger)).resolves.toEqual([]);

    expect(await tables(tenantSchemaName(id))).toEqual(["deposits", "schema_migrations", "withdrawals"]);
    expect(await count("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [id])).toBe(1);
  });

  it("leave nothing behind when the transaction rolls back, and do not change the caller's search path", async () => {
    const id = tenant(2);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const before = (await client.query<{ path: string }>("SHOW search_path")).rows[0]?.path;
      await provisionTenantSchema(client, id, NOW, logger);
      expect((await client.query<{ path: string }>("SHOW search_path")).rows[0]?.path).toBe(before);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    expect(await schemaExists(tenantSchemaName(id))).toBe(false);
    expect(await count("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [id])).toBe(0);
  });

  it("get a new tenant file at the next start, every registered schema alike", async () => {
    await migrateTenantSchema(pool, tenant(3), NOW, logger, { shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${tenantDir}/`) });
    await writeFile(join(tenantDir, "002_note.sql"), "CREATE TABLE notes (id int);");
    try {
      const report = await runMigrations(pool, logger, { shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${tenantDir}/`) });
      for (const id of [tenant(1), tenant(3)]) {
        expect(report.tenants[tenantSchemaName(id)]).toEqual(["002_note.sql"]);
        expect(await tables(tenantSchemaName(id))).toContain("notes");
      }
    } finally {
      await rm(join(tenantDir, "002_note.sql"));
    }
  });

  it("stop the start when an applied file was changed afterwards", async () => {
    await writeFile(join(tenantDir, "002_note.sql"), "CREATE TABLE notes (id bigint);");
    try {
      await expect(runMigrations(pool, logger, { shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${tenantDir}/`) })).rejects.toThrow("002_note.sql");
    } finally {
      await rm(join(tenantDir, "002_note.sql"));
    }
  });

  it("are migrated once when two instances start at the same time", async () => {
    const id = tenant(4);
    await Promise.all([migrateTenantSchema(pool, id, NOW, logger), migrateTenantSchema(pool, id, NOW, logger)]);
    await Promise.all([runMigrations(pool, logger), runMigrations(pool, logger)]);

    expect(await count(`SELECT 1 FROM "${tenantSchemaName(id)}".schema_migrations`)).toBe(4);
  });

  it("get the columns for the correlation id and the trace at the next start when they were made before them; their rows stay readable, and the version before can go on", async () => {
    const id = tenant(5);
    await migrateTenantSchema(pool, id, NOW, logger, { shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${tenantDir}/`) });
    await inTenant(
      id,
      async (client) => {
        expect(await depositAccepted(client, { user_id: "early", idempotency_key: "early-deposit" })).toBe(true);
        expect(await withdrawalAccepted(client, { user_id: "early", idempotency_key: "early-withdrawal" })).toBe(true);
      },
      true,
    );

    const report = await runMigrations(pool, logger);

    expect(report.tenants[tenantSchemaName(id)]).toEqual(["002_correlation_id.sql", "003_traceparent.sql", "004_created_at_indexes.sql"]);
    const early = { tenantId: id, amount: 500, correlationId: null, traceparent: null };
    await inTenant(id, async (client) => {
      await expect(depositRepository(client, id).findByIdempotencyKey("early", "early-deposit")).resolves.toMatchObject(early);
      await expect(withdrawalRepository(client, id).findByIdempotencyKey("early", "early-withdrawal")).resolves.toMatchObject(early);
      // What the version before writes: it does not know the trace.
      expect(await depositAccepted(client, { user_id: "early", correlation_id: "corr-1" })).toBe(true);
      expect(await withdrawalAccepted(client, { user_id: "early", correlation_id: "corr-1" })).toBe(true);
    });
  });
});

describe("while an update runs two versions", () => {
  const older = () => ({ shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${tenantDir}/`) });
  const read = (id: string) => new PostgresStore(pool, logger).tenantTransaction(id, ({ deposits }) => deposits.findByIdempotencyKey("user-1", "none"));

  it("a tenant whose schema the older one has made works with the newer one from its next look on", async () => {
    const id = tenant(20);
    await runMigrations(pool, logger);
    await migrateTenantSchema(pool, id, NOW, logger, older());
    await expect(read(id)).rejects.toMatchObject({ code: "42703" });

    const report = await runMigrations(pool, logger);

    expect(report.tenants[tenantSchemaName(id)]).toEqual(["002_correlation_id.sql", "003_traceparent.sql", "004_created_at_indexes.sql"]);
    await expect(read(id)).resolves.toBeNull();
  });

  it("a registered tenant whose schema is gone, or half restored, gets no empty one: that is logged, and the others are migrated", async () => {
    const [lost, half, behind] = [tenant(21), tenant(22), tenant(23)];
    for (const id of [lost, half]) {
      await migrateTenantSchema(pool, id, NOW, logger);
      await pool.query(`DROP SCHEMA "${tenantSchemaName(id)}" CASCADE`);
    }
    await pool.query(`CREATE SCHEMA "${tenantSchemaName(half)}"`);
    await migrateTenantSchema(pool, behind, NOW, logger, older());
    const lines = new RecordingLogger();
    try {
      const report = await runMigrations(pool, lines);

      expect(report.tenants).toEqual({ [tenantSchemaName(behind)]: ["002_correlation_id.sql", "003_traceparent.sql", "004_created_at_indexes.sql"] });
      expect(await schemaExists(tenantSchemaName(lost))).toBe(false);
      expect(await tables(tenantSchemaName(half))).toEqual([]);
      expect(lines.lines.filter(({ level }) => level === "error").map(({ fields }) => fields)).toEqual([lost, half].map((id) => ({ needsPerson: true, schema: tenantSchemaName(id) })));
    } finally {
      await pool.query("DELETE FROM shared.tenant_registry WHERE tenant_id = ANY($1)", [[lost, half]]);
    }
  });

  it("what fails for one tenant fails the run, but only after the others had their turn", async () => {
    const [busy, behind] = [tenant(24), tenant(25)];
    for (const id of [busy, behind]) await migrateTenantSchema(pool, id, NOW, logger, older());
    const user = await pool.connect();
    try {
      await user.query("BEGIN");
      await user.query(`LOCK TABLE "${tenantSchemaName(busy)}".deposits IN ACCESS SHARE MODE`);

      await expect(runMigrations(pool, logger)).rejects.toMatchObject({ code: "55P03" });

      await expect(read(behind)).resolves.toBeNull();
      await user.query("ROLLBACK");
    } finally {
      user.release();
    }
    await expect(runMigrations(pool, logger)).resolves.toMatchObject({ tenants: { [tenantSchemaName(busy)]: ["002_correlation_id.sql", "003_traceparent.sql", "004_created_at_indexes.sql"] } });
  });

  it("a file that the driver gave up on while the server went on is not half applied by the next tenant's commit", async () => {
    await pool.query("CREATE DATABASE slow_file");
    const uri = new URL(container.getConnectionUri());
    uri.pathname = "/slow_file";
    const folder = await mkdtemp(join(tmpdir(), "payments-slow-"));
    const [patient, impatient] = [createPool(uri.toString(), 2), createPool(uri.toString(), 1, 500)];
    try {
      await runMigrations(patient, logger);
      const [slow, quick] = [tenant(27), tenant(28)];
      for (const id of [slow, quick]) await migrateTenantSchema(patient, id, NOW, logger, older());
      // Half a second for a statement and 1.5 s for the whole file, which takes 1.6 s.
      const slowly = `SELECT pg_sleep(0.4) WHERE current_schema() = '${tenantSchemaName(slow)}';\n`;
      await copyFile(join(tenantDir, "001_init.sql"), join(folder, "001_init.sql"));
      await writeFile(join(folder, "901_slow.sql"), `CREATE TABLE slow (id integer);\n${slowly.repeat(4)}`);
      const newer = { shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${folder}/`) };

      await expect(runMigrations(impatient, logger, newer)).rejects.toThrow("Query read timeout");

      await expect(runMigrations(patient, logger, newer)).resolves.toMatchObject({ tenants: { [tenantSchemaName(slow)]: ["901_slow.sql"] } });
      await expect(runMigrations(patient, logger, newer)).resolves.toEqual({ shared: [], tenants: {} });
    } finally {
      await Promise.all([patient.end(), impatient.end()]);
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("a run that is told to end leaves the rest for another", async () => {
    const id = tenant(26);
    await migrateTenantSchema(pool, id, NOW, logger, older());

    await expect(runMigrations(pool, logger, MIGRATIONS_DIRS, AbortSignal.abort())).resolves.toEqual({ shared: [], tenants: {} });
    await expect(runMigrations(pool, logger)).resolves.toMatchObject({ tenants: { [tenantSchemaName(id)]: ["002_correlation_id.sql", "003_traceparent.sql", "004_created_at_indexes.sql"] } });
  });
});

describe("the tenant tables' constraints", () => {
  it("take amounts from 1 to 1 000 000 only", async () => {
    await inTenant(tenant(1), async (client) => {
      for (const amount of [1, 1_000_000]) expect(await depositAccepted(client, { amount }), String(amount)).toBe(true);
      for (const amount of [0, -5, 1_000_001]) expect(await depositAccepted(client, { amount }), String(amount)).toBe(false);
    });
  });

  it("take a correlation id of 1 to 128 characters, or none for a row from before it was kept", async () => {
    await inTenant(tenant(1), async (client) => {
      for (const correlation_id of [null, "c", "c".repeat(128)]) {
        expect(await depositAccepted(client, { correlation_id }), String(correlation_id)).toBe(true);
        expect(await withdrawalAccepted(client, { correlation_id }), String(correlation_id)).toBe(true);
      }
      for (const correlation_id of ["", "c".repeat(129)]) {
        expect(await depositAccepted(client, { correlation_id }), correlation_id).toBe(false);
        expect(await withdrawalAccepted(client, { correlation_id }), correlation_id).toBe(false);
      }
    });
  });

  it("keep one row per user and Idempotency-Key, and refuse a key of the wrong form", async () => {
    await inTenant(tenant(1), async (client) => {
      expect(await depositAccepted(client, { idempotency_key: "same" })).toBe(true);
      expect(await depositAccepted(client, { idempotency_key: "same" })).toBe(false);
      expect(await depositAccepted(client, { idempotency_key: "same", user_id: "user-2" })).toBe(true);
      expect(await depositAccepted(client, { idempotency_key: "has space" })).toBe(false);
    });
  });

  it("tie a deposit's reason, end time, job time and session to its status", async () => {
    await inTenant(tenant(1), async (client) => {
      const failed = { status: "failed", completed_at: NOW, next_check_at: null };
      expect(await depositAccepted(client, { ...failed, failure_reason: "expired" })).toBe(true);
      expect(await depositAccepted(client, failed)).toBe(false);
      expect(await depositAccepted(client, { next_check_at: null })).toBe(false);
      expect(await depositAccepted(client, { provider_session_id: "cs_1" })).toBe(false);
      expect(await depositAccepted(client, { status: "done" })).toBe(false);
    });
  });

  it("allow exactly the states, reasons and job times of the withdrawal saga", async () => {
    await inTenant(tenant(1), async (client) => {
      const debited = { status: "debited", next_debit_at: null, next_payout_at: NOW };
      expect(await withdrawalAccepted(client, {})).toBe(true);
      expect(await withdrawalAccepted(client, debited)).toBe(true);
      expect(await withdrawalAccepted(client, { ...debited, provider_payout_id: "po_1", payout_requested_at: NOW })).toBe(true);
      expect(await withdrawalAccepted(client, { status: "rejected", reason: "insufficient_credits", next_debit_at: null, completed_at: NOW })).toBe(true);
      expect(await withdrawalAccepted(client, { status: "failed", reason: "forced", next_debit_at: null })).toBe(true);
      expect(await withdrawalAccepted(client, { status: "refunded", reason: "declined", next_debit_at: null, completed_at: NOW })).toBe(true);

      expect(await withdrawalAccepted(client, { status: "rejected", reason: "forced", next_debit_at: null, completed_at: NOW })).toBe(false);
      expect(await withdrawalAccepted(client, { status: "failed", reason: "insufficient_credits", next_debit_at: null })).toBe(false);
      expect(await withdrawalAccepted(client, { status: "failed", reason: "forced", next_debit_at: null, completed_at: NOW })).toBe(false);
      expect(await withdrawalAccepted(client, { reason: "declined" })).toBe(false);
      expect(await withdrawalAccepted(client, { next_debit_at: null })).toBe(false);
      expect(await withdrawalAccepted(client, { provider_payout_id: "po_2" })).toBe(false);
      expect(await withdrawalAccepted(client, { payout_requested_at: NOW })).toBe(false);
    });
  });

  it("keep tenants apart: a row of one tenant is not in another's schema", async () => {
    await inTenant(tenant(1), async (client) => {
      expect(await depositAccepted(client, { user_id: "only-in-tenant-1" })).toBe(true);
      expect((await client.query("SELECT 1 FROM deposits WHERE user_id = 'only-in-tenant-1'")).rows).toHaveLength(1);
    });
    await inTenant(tenant(3), async (client) => {
      expect((await client.query("SELECT 1 FROM deposits WHERE user_id = 'only-in-tenant-1'")).rows).toHaveLength(0);
    });
  });
});
