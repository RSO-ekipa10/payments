import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { DEPOSITS, depositRepository, inboxRepository, providerEventRepository, tenantRegistryRepository, withdrawalRepository } from "../../src/adapters/postgres/postgres-repositories.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { useTenantSchema } from "../../src/adapters/postgres/tenant-scope.js";
import { newDeposit } from "../../src/domain/deposit.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";

// The SQL itself runs against PostgreSQL in tests/integration. Here a connection that records each statement shows that
// the tenant's schema is picked in one place, and only after the id was checked.

class RecordingClient extends EventEmitter {
  readonly statements: { sql: string; values: unknown[] | undefined }[] = [];
  released = false;
  /** Tenants the registry knows, in lower case. */
  readonly registered = new Set<string>();
  /** The rowCount of statements that start with a prefix; otherwise the number of `rows`. */
  rowCounts: [prefix: string, count: number][] = [];
  rows: unknown[] = [];
  /** The statement that fails. */
  failing: string | null = null;

  query(sql: string, values?: unknown[]) {
    this.statements.push({ sql, values });
    if (sql === this.failing) return Promise.reject(new Error(`${sql} failed`));
    if (sql.startsWith("SELECT 1 FROM shared.tenant_registry")) {
      const known = this.registered.has(String(values?.[0]));
      return Promise.resolve({ rows: known ? [{}] : [], rowCount: known ? 1 : 0 });
    }
    const count = this.rowCounts.find(([prefix]) => sql.startsWith(prefix))?.[1];
    return Promise.resolve({ rows: this.rows, rowCount: count ?? this.rows.length });
  }

  release(): void {
    this.released = true;
  }

  get sql(): string[] {
    return this.statements.map((statement) => statement.sql.split(" ").slice(0, 3).join(" "));
  }
}

const asDb = (client: RecordingClient) => client as unknown as pg.PoolClient;
const poolOf = (client: RecordingClient) => ({ connect: () => Promise.resolve(client), query: client.query.bind(client) }) as unknown as pg.Pool;
const SCHEMA = tenantSchemaName(TENANT_A);

describe("useTenantSchema", () => {
  it("puts the quoted schema of a registered tenant alone on the transaction's search path", async () => {
    const client = new RecordingClient();
    client.registered.add(TENANT_A);

    await expect(useTenantSchema(asDb(client), TENANT_A.toUpperCase())).resolves.toBe(SCHEMA);

    expect(client.statements).toEqual([
      { sql: "SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", values: [TENANT_A] },
      { sql: "SELECT set_config('search_path', $1, true)", values: [`"${SCHEMA}"`] },
    ]);
  });

  it.each(["", "acme", `${TENANT_A}; DROP SCHEMA shared`, 'x"; --', SCHEMA, `${TENANT_A}\n`])("refuses %j before any statement", async (value) => {
    const client = new RecordingClient();
    await expect(useTenantSchema(asDb(client), value)).rejects.toThrow("UUID");
    expect(client.statements).toEqual([]);
  });

  it("throws TenantNotReady for a tenant without a schema, and leaves the search path alone", async () => {
    const client = new RecordingClient();
    await expect(useTenantSchema(asDb(client), TENANT_A)).rejects.toBeInstanceOf(TenantNotReady);
    expect(client.sql).toEqual(["SELECT 1 FROM"]);
  });

  it("is the only code in src that sets a search path, apart from the migrations' own", () => {
    const src = fileURLToPath(new URL("../../src/", import.meta.url));
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
    const setting = files.filter((file) => readFileSync(join(src, file), "utf8").includes("'search_path'"));
    expect(setting.map((file) => relative(".", file).replaceAll("\\", "/")).sort()).toEqual(["adapters/postgres/migrate.ts", "adapters/postgres/tenant-scope.ts"]);
  });
});

describe("PostgresStore.tenantTransaction", () => {
  it("runs BEGIN, the tenant lookup, the search path, the work and COMMIT on one connection, and gives it back", async () => {
    const client = new RecordingClient();
    client.registered.add(TENANT_A);
    const store = new PostgresStore(poolOf(client));

    await store.tenantTransaction(TENANT_A, async (r) => {
      await r.deposits.findByIdempotencyKey("user-1", "key-1");
    });

    expect(client.sql).toEqual(["BEGIN", "SELECT 1 FROM", "SELECT set_config('search_path', $1,", "SELECT id, user_id,", "COMMIT"]);
    expect(client.released).toBe(true);
  });

  it("rolls back and gives the connection back when the tenant is not ready or the work throws, and never commits", async () => {
    for (const registered of [false, true]) {
      const client = new RecordingClient();
      if (registered) client.registered.add(TENANT_A);
      const run = new PostgresStore(poolOf(client)).tenantTransaction(TENANT_A, () => Promise.reject(new Error("the work failed")));

      await expect(run).rejects.toThrow(registered ? "the work failed" : "not ready");
      expect(client.sql.at(-1)).toBe("ROLLBACK");
      expect(client.sql).not.toContain("COMMIT");
      expect(client.released).toBe(true);
    }
  });

  it("runs what waits for the commit after it, and not at all when the work or the COMMIT itself fails", async () => {
    const seen: string[][] = [];
    const attempt = (client: RecordingClient, fail: boolean) => {
      client.registered.add(TENANT_A);
      return new PostgresStore(poolOf(client)).tenantTransaction(TENANT_A, (r) => {
        r.afterCommit(() => seen.push(client.sql));
        return fail ? Promise.reject(new Error("the work failed")) : Promise.resolve("done");
      });
    };
    const uncommitted = new RecordingClient();
    uncommitted.failing = "COMMIT";

    await expect(attempt(new RecordingClient(), true)).rejects.toThrow("the work failed");
    await expect(attempt(uncommitted, false)).rejects.toThrow("COMMIT failed");
    expect(seen).toEqual([]);

    await expect(attempt(new RecordingClient(), false)).resolves.toBe("done");
    expect(seen.map((sql) => sql.at(-1))).toEqual(["COMMIT"]);
  });

  it("refuses an id that is no UUID before it takes a connection", async () => {
    const client = new RecordingClient();
    await expect(new PostgresStore(poolOf(client)).tenantTransaction("acme", () => Promise.resolve())).rejects.toThrow("UUID");
    expect(client.statements).toEqual([]);
  });

  it("provisions a tenant schema only inside a transaction", async () => {
    const store = new PostgresStore(poolOf(new RecordingClient()));
    await expect(store.repositories.tenants.provision(TENANT_A, new Date())).rejects.toThrow("inside a transaction only");
  });
});

describe("the repositories", () => {
  const NOW = new Date("2026-11-01T10:00:00.000Z");

  it("report false for an inbox or provider event id recorded before", async () => {
    const client = new RecordingClient();
    client.rowCounts = [["INSERT INTO shared.inbox", 0], ["INSERT INTO shared.provider_events", 1]];

    await expect(inboxRepository(asDb(client)).markProcessed("c", { id: "e", type: "t" }, NOW)).resolves.toBe(false);
    await expect(providerEventRepository(asDb(client)).markReceived({ id: "evt", type: "t", objectId: "cs" }, NOW)).resolves.toBe(true);
  });

  it("find no deposit or withdrawal for an id that is no UUID, without asking the database", async () => {
    const client = new RecordingClient();
    await expect(depositRepository(asDb(client), TENANT_A).get("not-an-id")).resolves.toBeNull();
    await expect(withdrawalRepository(asDb(client), TENANT_A).get("not-an-id", { forUpdate: true })).resolves.toBeNull();
    await expect(tenantRegistryRepository(asDb(client), true, new RecordingLogger()).exists("acme")).resolves.toBe(false);
    expect(client.statements).toEqual([]);
  });

  it("fail a save that updated no row, and lock what they claim", async () => {
    const client = new RecordingClient();
    client.rowCounts = [["UPDATE", 0]];
    const deposit = newDeposit({ id: "018f3c1e-7a00-7000-8000-000000000001", tenantId: TENANT_A, userId: "u", amount: 5, idempotencyKey: "k", requestHash: "h", correlationId: "corr-1", now: NOW });

    await expect(depositRepository(asDb(client), TENANT_A).save(deposit)).rejects.toThrow(`deposits has no row ${deposit.id}`);
    await depositRepository(asDb(client), TENANT_A).claimDue(NOW, 5);
    await withdrawalRepository(asDb(client), TENANT_A).claimPayoutDue(NOW, 5);
    expect(client.statements.slice(1).map(({ sql }) => sql.endsWith("FOR UPDATE SKIP LOCKED"))).toEqual([true, true]);
  });

  it("give every field of a row back, with the tenant from the scope rather than from a column", async () => {
    const client = new RecordingClient();
    const deposit = newDeposit({ id: "018f3c1e-7a00-7000-8000-000000000001", tenantId: TENANT_A, userId: "u", amount: 5, idempotencyKey: "k", requestHash: "h", correlationId: "corr-1", now: NOW });
    const { values } = DEPOSITS.insert(deposit, "user_id, idempotency_key");
    client.rows = [Object.fromEntries(DEPOSITS.columns.split(", ").map((column, index) => [column, values[index]]))];

    await expect(depositRepository(asDb(client), TENANT_A).get(deposit.id)).resolves.toEqual(deposit);
    expect(DEPOSITS.columns).not.toContain("tenant");
  });
});
