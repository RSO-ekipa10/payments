import pg from "pg";
import type { CloudEvent } from "../../domain/events.js";
import type { Logger, OutboxRepository, OutboxRow, Repositories, Store, TenantRepositories } from "../../usecases/ports.js";
import { tenantSchemaName } from "./migrate.js";
import { depositRepository, inboxRepository, providerEventRepository, tenantRegistryRepository, withdrawalRepository } from "./postgres-repositories.js";
import { useTenantSchema } from "./tenant-scope.js";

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
  publishedAt: row.published_at,
  attempts: row.attempts,
  lastError: row.last_error,
});

function outboxRepository(db: Queryable): OutboxRepository {
  return {
    async add(message) {
      await db.query("INSERT INTO shared.outbox (id, aggregate_id, subject, type, payload, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)", [
        message.id,
        message.aggregateId,
        message.subject,
        message.type,
        JSON.stringify(message.payload),
        message.createdAt,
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
    async purgePublished(olderThan) {
      return (await db.query("DELETE FROM shared.outbox WHERE published_at < $1", [olderThan])).rowCount ?? 0;
    },
  };
}

/** The shared repositories over the connection of a transaction, or over the pool, where each call stands alone. */
export function repositoriesOver(db: Queryable, inTransaction: boolean, logger: Logger): Repositories {
  return {
    outbox: outboxRepository(db),
    inbox: inboxRepository(db),
    providerEvents: providerEventRepository(db),
    tenants: tenantRegistryRepository(db, inTransaction, logger),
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
    return this.onOneConnection((client) => work(repositoriesOver(client, true, this.logger)));
  }

  async tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>): Promise<T> {
    // A crafted id is refused before it costs a connection (as a rejection: async); useTenantSchema checks it again.
    tenantSchemaName(tenantId);
    return this.onOneConnection(async (client) => {
      await useTenantSchema(client, tenantId);
      const id = tenantId.toLowerCase();
      return work({ ...repositoriesOver(client, true, this.logger), deposits: depositRepository(client, id), withdrawals: withdrawalRepository(client, id) });
    });
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  /** BEGIN, the work, COMMIT on one connection; ROLLBACK when the work throws, and the connection goes back either way. */
  private async onOneConnection<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // A failed rollback must not hide why the work failed.
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

/** Short connect timeout: a request that waits for the database answers 500 quickly instead of hanging. */
export const createPool = (connectionString: string, max: number): pg.Pool => new pg.Pool({ connectionString, max, connectionTimeoutMillis: 3000, idleTimeoutMillis: 30_000 });
