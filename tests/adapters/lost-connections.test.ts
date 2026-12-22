import { EventEmitter } from "node:events";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { migrateTenantSchema, runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { RecordingLogger, TENANT_A } from "../support/harness.js";

/**
 * The driver's pool over connections without a server; `connections` holds every one it made. A connection is lost right
 * after a statement that matches `loseAfter`, or when a test calls lose().
 */
function poolWithoutServer(loseAfter?: RegExp) {
  const connections: Connection[] = [];

  /** What the pool uses of pg's client. A lost one emits errors, which throw when nobody listens, and runs nothing more. */
  class Connection extends EventEmitter {
    _queryable = true;
    readonly statements: string[] = [];

    constructor() {
      super();
      connections.push(this);
    }

    connect(done: (error?: Error) => void): void {
      done();
    }

    query(sent: string | { text: string }): Promise<{ rows: unknown[]; rowCount: number }> {
      const statement = typeof sent === "string" ? sent : sent.text;
      if (!this._queryable) return Promise.reject(new Error("Client has encountered a connection error and is not queryable"));
      this.statements.push(statement);
      if (loseAfter?.test(statement)) this.lose();
      const rows = statement.startsWith("SELECT 1 FROM shared.tenant_registry") ? [{}] : [];
      return Promise.resolve({ rows, rowCount: rows.length });
    }

    lose(): void {
      this._queryable = false;
      this.emit("error", Object.assign(new Error("terminating connection due to idle-in-transaction timeout"), { code: "25P03" }));
      this.emit("error", new Error("Connection terminated unexpectedly"));
    }

    end(done?: () => void): void {
      done?.();
    }
  }

  const pool = new pg.Pool({ max: 1, Client: Connection as unknown as new () => pg.ClientBase });
  return { pool, connections };
}

const failureOf = (work: Promise<unknown>): Promise<unknown> => work.then(() => null, (error: unknown) => error);

describe("a database connection that is lost while it is in use", () => {
  it("fails the transaction as unavailable, not the process, and the next one gets a new connection", async () => {
    const { pool, connections } = poolWithoutServer();
    const store = new PostgresStore(pool);

    const failure = await failureOf(
      store.tenantTransaction(TENANT_A, () => {
        connections[0]?.lose();
        return Promise.resolve("done");
      }),
    );

    expect(failure).toMatchObject({ message: expect.stringContaining("not queryable") });
    expect(databaseUnavailable(failure)).toBe(true);
    expect(connections[0]?.statements).not.toContain("COMMIT");
    expect(pool.totalCount).toBe(0);
    await expect(store.transaction(() => Promise.resolve("done"))).resolves.toBe("done");
    expect(connections).toHaveLength(2);
  });

  it("fails the migrations at start, which are tried again", async () => {
    const { pool } = poolWithoutServer(/pg_advisory_lock/);

    expect(databaseUnavailable(await failureOf(runMigrations(pool, new RecordingLogger())))).toBe(true);
    expect(pool.totalCount).toBe(0);
  });

  it("fails the migration of one tenant", async () => {
    const { pool } = poolWithoutServer(/pg_advisory_xact_lock/);

    expect(databaseUnavailable(await failureOf(migrateTenantSchema(pool, TENANT_A, new Date(), new RecordingLogger())))).toBe(true);
    expect(pool.totalCount).toBe(0);
  });

  it("goes back into the pool when all is well, with no listener of ours left on it", async () => {
    const { pool, connections } = poolWithoutServer();
    const store = new PostgresStore(pool);
    await store.transaction(() => Promise.resolve());
    const listeners = connections[0]?.listenerCount("error");
    await store.transaction(() => Promise.resolve());

    expect(connections).toHaveLength(1);
    expect(connections[0]?.statements).toEqual(["BEGIN", "COMMIT", "BEGIN", "COMMIT"]);
    expect(connections[0]?.listenerCount("error")).toBe(listeners);
    expect(pool.idleCount).toBe(1);
  });
});

describe("a database that says nothing any more", () => {
  it("costs one wait: no rollback on the silent connection, and the pool closes it", async () => {
    const { pool, connections } = poolWithoutServer();
    // What pg throws when its own query_timeout runs out.
    const silence = new Error("Query read timeout");

    await expect(new PostgresStore(pool).transaction(() => Promise.reject(silence))).rejects.toBe(silence);

    expect(databaseUnavailable(silence)).toBe(true);
    expect(connections[0]?.statements).toEqual(["BEGIN"]);
    expect(pool.totalCount).toBe(0);
  });

  it("is not taken for one that ended the statement itself: then the work is rolled back and the connection stays", async () => {
    const { pool, connections } = poolWithoutServer();
    const ended = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });

    await expect(new PostgresStore(pool).transaction(() => Promise.reject(ended))).rejects.toBe(ended);

    expect(connections[0]?.statements).toEqual(["BEGIN", "ROLLBACK"]);
    expect(pool.idleCount).toBe(1);
  });
});
