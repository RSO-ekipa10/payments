import pg from "pg";
import type { CloudEvent } from "../../domain/events.js";
import type { Logger, OutboxRepository, OutboxRow, Repositories, Store, TenantRepositories } from "../../usecases/ports.js";
import { withAfterCommit } from "../after-commit.js";
import { currentTraceparent } from "../tracing/events.js";
import { tenantSchemaName } from "./migrate.js";
import { depositRepository, exchangeRateRepository, inboxRepository, providerEventRepository, purge, tenantRegistryRepository, withdrawalRepository } from "./postgres-repositories.js";
import { useTenantSchema } from "./tenant-scope.js";
import { inTransaction, withClient } from "./with-client.js";

type Queryable = Pick<pg.Pool, "query">;

// The advisory lock of the outbox claim. Advisory keys share one space per database; the migration lock is 726_001.
export const OUTBOX_RELAY_LOCK_KEY = 726_002;

interface OutboxDbRow {
  id: string;
  aggregate_id: string;
  subject: string;
  type: string;
  payload: CloudEvent<unknown>;
  created_at: Date;
  traceparent: string | null;
  published_at: Date | null;
  attempts: number;
  last_error: string | null;
}

const toOutboxRow = (row: OutboxDbRow): OutboxRow => ({
  id: row.id,
  aggregateId: row.aggregate_id,
  subject: row.subject,
  type: row.type,
  payload: row.payload,
  createdAt: row.created_at,
  traceparent: row.traceparent,
  publishedAt: row.published_at,
  attempts: row.attempts,
  lastError: row.last_error,
});

function outboxRepository(db: Queryable): OutboxRepository {
  return {
    async add(message) {
      await db.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at, traceparent) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)", [
        message.id,
        message.aggregateId,
        message.subject,
        message.type,
        JSON.stringify(message.payload),
        message.createdAt,
        currentTraceparent(),
      ]);
    },
    async claimBatch(limit) {
      // One relay at a time, or two replicas (a rolling update runs two) publish batches side by side and a tenant's
      // events can arrive out of order. The lock ends with the transaction, also when the connection breaks.
      const { rows: lock } = await db.query<{ held: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS held", [OUTBOX_RELAY_LOCK_KEY]);
      if (lock[0]?.held !== true) return [];
      const { rows } = await db.query<OutboxDbRow>("SELECT * FROM shared.outbox WHERE published_at IS NULL ORDER BY created_at, id LIMIT $1 FOR UPDATE SKIP LOCKED", [limit]);
      return rows.map(toOutboxRow);
    },
    async markPublished(id, at) {
      await db.query("UPDATE shared.outbox SET published_at = $2 WHERE id = $1", [id, at]);
    },
    async markFailed(id, error) {
      await db.query("UPDATE shared.outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1", [id, error]);
    },
    async oldestWaiting() {
      const { rows } = await db.query<{ oldest: Date | null }>("SELECT min(created_at) AS oldest FROM shared.outbox WHERE published_at IS NULL");
      return rows[0]?.oldest ?? null;
    },
    purgePublished: (olderThan) => purge(db, "shared.outbox", "published_at", olderThan),
  };
}

/** The shared repositories over the connection of a transaction, or over the pool, where each call stands alone. */
export function repositoriesOver(db: Queryable, inTransaction: boolean, logger: Logger): Repositories {
  return {
    outbox: outboxRepository(db),
    inbox: inboxRepository(db),
    providerEvents: providerEventRepository(db),
    tenants: tenantRegistryRepository(db, inTransaction, logger),
    exchangeRates: exchangeRateRepository(db),
  };
}

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export class PostgresStore implements Store {
  readonly repositories: Repositories;

  constructor(
    private readonly pool: pg.Pool,
    private readonly logger: Logger = quiet,
  ) {
    this.repositories = repositoriesOver(pool, false, logger);
  }

  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return withClient(this.pool, (client) => inTransaction(client, () => work(repositoriesOver(client, true, this.logger))));
  }

  async tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>): Promise<T> {
    // A crafted id is refused before it costs a connection (as a rejection: async); useTenantSchema checks it again.
    tenantSchemaName(tenantId);
    return withAfterCommit((afterCommit) =>
      withClient(this.pool, (client) =>
        inTransaction(client, async () => {
          await useTenantSchema(client, tenantId);
          const id = tenantId.toLowerCase();
          return work({ ...repositoriesOver(client, true, this.logger), deposits: depositRepository(client, id), withdrawals: withdrawalRepository(client, id), afterCommit });
        }),
      ),
    );
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}

/**
 * A connection that cannot be had within 3 s fails the request instead of queueing it forever, and so does a statement
 * after `statementTimeoutMs`, waits for a row lock included. The server ends it, and pg itself a second later when the
 * server says nothing at all (it hangs, or the network to it is gone). A transaction nobody goes on with ends too, but
 * not before the relay's wait for the broker inside one is over. So nothing holds one of the few connections for good.
 */
export function createPool(connectionString: string, max: number, statementTimeoutMs = 5000): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs + 1000,
    idle_in_transaction_session_timeout: Math.max(10_000, 2 * statementTimeoutMs),
  });
  return neverWithoutListener(pool);
}

/**
 * The pool stops listening to a client as it hands it out, and withClient begins a moment later. PostgreSQL can end a new
 * connection right between the two, and an error nobody listens to ends the process. The next statement fails anyway.
 */
function neverWithoutListener(pool: pg.Pool): pg.Pool {
  return pool.on("connect", (client) => void client.on("error", () => undefined));
}

/** One connection without those limits: a migration, or the wait for another instance's, may take longer. */
export const createMigrationPool = (connectionString: string): pg.Pool => neverWithoutListener(new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000 }));
