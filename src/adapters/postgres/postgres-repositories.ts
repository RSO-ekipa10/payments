import type pg from "pg";
import { isUuid } from "../../domain/ids.js";
import type { Deposit } from "../../domain/deposit.js";
import type { ExchangeRates } from "../../domain/exchange-rates.js";
import type { Withdrawal } from "../../domain/withdrawal.js";
import type { DepositRepository, ExchangeRateRepository, InboxRepository, Logger, NextPlace, ProviderEventRepository, TenantRegistryRepository, UserAndTenantLimits, WithdrawalRepository } from "../../usecases/ports.js";
import { provisionTenantSchema } from "./migrate.js";
import { Table } from "./table.js";

type Queryable = Pick<pg.Pool, "query">;

// The shared tables always carry "shared."; the tenant tables never name a schema and live under the search path that
// useTenantSchema (tenant-scope.ts) set for the transaction.

/** Records an id once; false when it was there already. */
const recordOnce = async (db: Queryable, text: string, values: unknown[]): Promise<boolean> => (await db.query(text, values)).rowCount === 1;

export const PURGE_BATCH = 5000;

/**
 * Deletes the rows of a shared table whose `column` is before `olderThan`; returns how many. In batches: one DELETE of
 * everything that piled up while the service was down could run into the statement timeout, and so could every later one.
 */
export async function purge(db: Queryable, table: `shared.${string}`, column: string, olderThan: Date): Promise<number> {
  const statement = `DELETE FROM ${table} WHERE ctid = ANY (ARRAY(SELECT ctid FROM ${table} WHERE ${column} < $1 LIMIT ${PURGE_BATCH}))`;
  for (let purged = 0; ; ) {
    const removed = (await db.query(statement, [olderThan])).rowCount ?? 0;
    purged += removed;
    if (removed < PURGE_BATCH) return purged;
  }
}

export const inboxRepository = (db: Queryable): InboxRepository => ({
  markProcessed: (consumer, event, at) =>
    recordOnce(db, "INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, $2, $3, $4) ON CONFLICT (consumer, event_id) DO NOTHING", [
      consumer,
      event.id,
      event.type,
      at,
    ]),
  purgeProcessed: (olderThan) => purge(db, "shared.inbox", "processed_at", olderThan),
});

export const providerEventRepository = (db: Queryable): ProviderEventRepository => ({
  markReceived: (event, at) =>
    recordOnce(db, "INSERT INTO shared.provider_events (event_id, event_type, object_id, received_at) VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING", [
      event.id,
      event.type,
      event.objectId,
      at,
    ]),
  purgeReceived: (olderThan) => purge(db, "shared.provider_events", "received_at", olderThan),
});

interface ExchangeRateRow {
  rates: ExchangeRates["rates"];
  published_at: Date;
  next_at: Date;
}

export const exchangeRateRepository = (db: Queryable): ExchangeRateRepository => ({
  async latest() {
    const { rows } = await db.query<ExchangeRateRow>("SELECT rates, published_at, next_at FROM shared.exchange_rates WHERE base = 'EUR'");
    const row = rows[0];
    return row === undefined ? null : { rates: row.rates, publishedAt: row.published_at, nextAt: row.next_at };
  },
  // The condition is for two Pods that ask at the same time: the older answer never replaces the newer one.
  async save({ rates, publishedAt, nextAt }) {
    await db.query(
      `INSERT INTO shared.exchange_rates AS known (base, rates, published_at, next_at) VALUES ('EUR', $1, $2, $3)
       ON CONFLICT (base) DO UPDATE SET rates = excluded.rates, published_at = excluded.published_at, next_at = excluded.next_at
       WHERE known.published_at <= excluded.published_at`,
      [JSON.stringify(rates), publishedAt, nextAt],
    );
  },
});

/** `provision` needs the connection of an open transaction: over the pool each statement would go to another one. */
export function tenantRegistryRepository(db: Queryable, inTransaction: boolean, logger: Logger): TenantRegistryRepository {
  return {
    async list() {
      const { rows } = await db.query<{ tenant_id: string }>("SELECT tenant_id FROM shared.tenant_registry ORDER BY tenant_id");
      return rows.map((row) => row.tenant_id);
    },
    async exists(tenantId) {
      if (!isUuid(tenantId)) return false;
      const { rows } = await db.query("SELECT 1 FROM shared.tenant_registry WHERE tenant_id = $1", [tenantId.toLowerCase()]);
      return rows.length > 0;
    },
    async provision(tenantId, at) {
      if (!inTransaction) throw new Error("A tenant schema is provisioned inside a transaction only");
      await provisionTenantSchema(db, tenantId, at, logger);
    },
  };
}

export const DEPOSITS = new Table<Deposit>("deposits", {
  id: "id",
  userId: "user_id",
  amount: "amount",
  status: "status",
  idempotencyKey: "idempotency_key",
  requestHash: "request_hash",
  correlationId: "correlation_id",
  traceparent: "traceparent",
  providerSessionId: "provider_session_id",
  checkoutUrl: "checkout_url",
  failureReason: "failure_reason",
  expiresAt: "expires_at",
  checkAttempts: "check_attempts",
  nextCheckAt: "next_check_at",
  lastError: "last_error",
  createdAt: "created_at",
  updatedAt: "updated_at",
  completedAt: "completed_at",
});

export const WITHDRAWALS = new Table<Withdrawal>("withdrawals", {
  id: "id",
  userId: "user_id",
  amount: "amount",
  status: "status",
  idempotencyKey: "idempotency_key",
  requestHash: "request_hash",
  correlationId: "correlation_id",
  traceparent: "traceparent",
  reason: "reason",
  providerPayoutId: "provider_payout_id",
  debitAttempts: "debit_attempts",
  nextDebitAt: "next_debit_at",
  payoutAttempts: "payout_attempts",
  nextPayoutAt: "next_payout_at",
  payoutRequestedAt: "payout_requested_at",
  lastError: "last_error",
  createdAt: "created_at",
  updatedAt: "updated_at",
  completedAt: "completed_at",
});

/** What save() writes; who, how much, the key, the correlation id, the trace and the creation never change. */
const DEPOSIT_CHANGES = ["status", "providerSessionId", "checkoutUrl", "failureReason", "checkAttempts", "nextCheckAt", "lastError", "updatedAt", "completedAt"] as const;
const WITHDRAWAL_CHANGES = [
  "status",
  "reason",
  "providerPayoutId",
  "debitAttempts",
  "nextDebitAt",
  "payoutAttempts",
  "nextPayoutAt",
  "payoutRequestedAt",
  "lastError",
  "updatedAt",
  "completedAt",
] as const;

/** What deposits and withdrawals share: insert once per user and key, read, save, count. `countsFor`: the interval that a row counts, in SQL. */
function rowsOf<T extends Deposit | Withdrawal>(db: Queryable, table: Table<T>, tenantId: string, changeable: readonly (keyof Omit<T, "tenantId">)[], countsFor: string) {
  const select = `SELECT ${table.columns} FROM ${table.name}`;
  const many = async (text: string, values: unknown[]): Promise<T[]> => {
    const { rows } = await db.query<Record<string, unknown>>(text, values);
    return rows.map((row) => table.toEntity(row, tenantId));
  };
  const one = async (text: string, values: unknown[]): Promise<T | null> => (await many(text, values))[0] ?? null;
  let alone: Promise<unknown> | undefined;
  /** Until the transaction ends nobody else counts these rows of the tenant. */
  const countAlone = () => (alone ??= db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${table.name} of ${tenantId}`]));
  return {
    select,
    many,
    countAlone,
    nextPlace: async (userId: string, { perUser, perTenant }: UserAndTenantLimits, now: Date): Promise<NextPlace> => {
      await countAlone();
      // Nothing counts longer than a day, which keeps it to a part of the index on created_at. The limit is used up while
      // its n-th latest end is still to come.
      const end = `created_at + ${countsFor}`;
      const { rows } = await db.query<NextPlace>(
        `SELECT (array_agg(${end} ORDER BY ${end} DESC) FILTER (WHERE user_id = $1))[$3::int] AS "user", (array_agg(${end} ORDER BY ${end} DESC))[$4::int] AS tenant
           FROM ${table.name} WHERE created_at > $2::timestamptz - interval '24 hours' AND ${end} > $2`,
        [userId, now, perUser, perTenant],
      );
      return rows[0] ?? { user: null, tenant: null };
    },
    rows: {
      async insert(entity: T): Promise<boolean> {
        const { text, values } = table.insert(entity, "user_id, idempotency_key");
        return (await db.query(text, values)).rowCount === 1;
      },
      get(id: string, options?: { forUpdate?: boolean }): Promise<T | null> {
        // An id that is no UUID names no row; PostgreSQL would answer with an error instead.
        if (!isUuid(id)) return Promise.resolve(null);
        return one(`${select} WHERE id = $1${options?.forUpdate ? " FOR UPDATE" : ""}`, [id]);
      },
      findByIdempotencyKey: (userId: string, key: string): Promise<T | null> => one(`${select} WHERE user_id = $1 AND idempotency_key = $2`, [userId, key]),
      async save(entity: T): Promise<void> {
        const { text, values } = table.update(entity, changeable);
        if ((await db.query(text, values)).rowCount !== 1) throw new Error(`${table.name} has no row ${entity.id}`);
      },
    },
  };
}

/** The deposits of the tenant whose schema is on the search path; `tenantId` fills the entities. */
export function depositRepository(db: Queryable, tenantId: string): DepositRepository {
  const { select, many, countAlone, nextPlace, rows } = rowsOf(db, DEPOSITS, tenantId, DEPOSIT_CHANGES, "interval '24 hours'");
  return {
    ...rows,
    // SKIP LOCKED: a deposit another instance is looking at is left to it.
    claimDue: (now, limit) => many(`${select} WHERE status = 'pending' AND next_check_at <= $1 ORDER BY next_check_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`, [now, limit]),
    async countOpen(userId) {
      await countAlone();
      // Served by deposits_check_due_idx, which holds the pending rows alone.
      const { rows: counts } = await db.query<{ user: number; tenant: number }>(
        `SELECT count(*) FILTER (WHERE user_id = $1)::int AS "user", count(*)::int AS tenant FROM ${DEPOSITS.name} WHERE status = 'pending'`,
        [userId],
      );
      return counts[0] ?? { user: 0, tenant: 0 };
    },
    nextPlace,
  };
}

/** The withdrawals of the tenant whose schema is on the search path. */
export function withdrawalRepository(db: Queryable, tenantId: string): WithdrawalRepository {
  // As countsForMs in the domain.
  const countsFor = "CASE WHEN reason = 'trading_unavailable' THEN interval '1 hour' ELSE interval '24 hours' END";
  const { select, many, nextPlace, rows } = rowsOf(db, WITHDRAWALS, tenantId, WITHDRAWAL_CHANGES, countsFor);
  const due = (status: "requested" | "debited", column: "next_debit_at" | "next_payout_at") => (now: Date, limit: number) =>
    many(`${select} WHERE status = '${status}' AND ${column} <= $1 ORDER BY ${column}, id LIMIT $2 FOR UPDATE SKIP LOCKED`, [now, limit]);
  return {
    ...rows,
    claimDebitDue: due("requested", "next_debit_at"),
    claimPayoutDue: due("debited", "next_payout_at"),
    // Read once a day, so it needs no index. updated_at is when one failed, but moves with every look at a payout.
    listWaiting: (before, limit) =>
      many(
        `${select} WHERE (status = 'failed' AND updated_at < $1) OR (status = 'debited' AND COALESCE(payout_requested_at, created_at) < $1) ORDER BY created_at, id LIMIT $2`,
        [before, limit],
      ),
    nextPlace,
  };
}
