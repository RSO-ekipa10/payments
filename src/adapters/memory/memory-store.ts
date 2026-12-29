import { isUuid } from "../../domain/ids.js";
import type { Deposit } from "../../domain/deposit.js";
import type { ExchangeRates } from "../../domain/exchange-rates.js";
import { countsForMs } from "../../domain/withdrawal.js";
import type { Withdrawal } from "../../domain/withdrawal.js";
import { TenantNotReady } from "../../usecases/errors.js";
import type { DepositRepository, NextPlace, OutboxRow, Repositories, Store, TenantRepositories, UserAndTenantLimits, WithdrawalRepository } from "../../usecases/ports.js";
import { withAfterCommit } from "../after-commit.js";
import { currentTraceparent } from "../tracing/events.js";

interface TenantRows {
  deposits: Deposit[];
  withdrawals: Withdrawal[];
}

export interface MemoryState {
  outbox: OutboxRow[];
  inbox: { consumer: string; id: string; type: string; at: Date }[];
  providerEvents: { id: string; type: string; objectId: string; at: Date }[];
  /** The tenants with a "schema", by id in lower case. */
  tenants: Map<string, TenantRows>;
  exchangeRates: ExchangeRates | null;
}

const emptyState = (): MemoryState => ({ outbox: [], inbox: [], providerEvents: [], tenants: new Map(), exchangeRates: null });

/** Like DELETE ... WHERE at < olderThan: removes in place and says how many went. */
function removeOlder<T>(rows: T[], at: (row: T) => Date | null, olderThan: Date): number {
  const kept = rows.filter((row) => {
    const time = at(row);
    return time === null || time >= olderThan;
  });
  const removed = rows.length - kept.length;
  rows.splice(0, rows.length, ...kept);
  return removed;
}

function sharedRepositories(state: () => MemoryState): Repositories {
  /** Copies of the unpublished rows, oldest first. */
  const waiting = (): OutboxRow[] =>
    state()
      .outbox.filter((row) => row.publishedAt === null)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map((row) => ({ ...row }));
  return {
    outbox: {
      add(message) {
        state().outbox.push({ ...message, traceparent: currentTraceparent(), publishedAt: null, attempts: 0, lastError: null });
        return Promise.resolve();
      },
      // Transactions run one at a time here, so a claim is always the only one.
      claimBatch: (limit) => Promise.resolve(waiting().slice(0, limit)),
      oldestWaiting: () => Promise.resolve(waiting()[0]?.createdAt ?? null),
      markPublished(id, at) {
        const row = state().outbox.find((candidate) => candidate.id === id);
        if (row) row.publishedAt = at;
        return Promise.resolve();
      },
      markFailed(id, error) {
        const row = state().outbox.find((candidate) => candidate.id === id);
        if (row) Object.assign(row, { attempts: row.attempts + 1, lastError: error });
        return Promise.resolve();
      },
      purgePublished: (olderThan) => Promise.resolve(removeOlder(state().outbox, (row) => row.publishedAt, olderThan)),
    },
    inbox: {
      markProcessed(consumer, event, at) {
        const rows = state().inbox;
        if (rows.some((row) => row.consumer === consumer && row.id === event.id)) return Promise.resolve(false);
        rows.push({ consumer, id: event.id, type: event.type, at });
        return Promise.resolve(true);
      },
      purgeProcessed: (olderThan) => Promise.resolve(removeOlder(state().inbox, (row) => row.at, olderThan)),
    },
    providerEvents: {
      markReceived(event, at) {
        const rows = state().providerEvents;
        if (rows.some((row) => row.id === event.id)) return Promise.resolve(false);
        rows.push({ id: event.id, type: event.type, objectId: event.objectId, at });
        return Promise.resolve(true);
      },
      purgeReceived: (olderThan) => Promise.resolve(removeOlder(state().providerEvents, (row) => row.at, olderThan)),
    },
    tenants: {
      list: () => Promise.resolve([...state().tenants.keys()].sort()),
      exists: (tenantId) => Promise.resolve(isUuid(tenantId) && state().tenants.has(tenantId.toLowerCase())),
      provision(tenantId) {
        if (!isUuid(tenantId)) return Promise.reject(new Error("A tenant id must be a UUID"));
        const id = tenantId.toLowerCase();
        if (!state().tenants.has(id)) state().tenants.set(id, { deposits: [], withdrawals: [] });
        return Promise.resolve();
      },
    },
    exchangeRates: {
      latest: () => Promise.resolve(structuredClone(state().exchangeRates)),
      save(rates) {
        const known = state().exchangeRates;
        if (known === null || known.publishedAt <= rates.publishedAt) state().exchangeRates = structuredClone(rates);
        return Promise.resolve();
      },
    },
  };
}

type Movement = Deposit | Withdrawal;

/** What deposits and withdrawals share, as the tables' unique keys would enforce it. */
function movementRows<T extends Movement>(rows: () => T[], tenantId: string, kind: string, countsFor: (row: T) => number) {
  // Copies in and out: a caller never holds a stored row.
  const copy = (row: T | undefined): T | null => (row ? { ...row, tenantId } : null);
  return {
    insert: (entity: T): Promise<boolean> => {
      const all = rows();
      if (all.some((row) => row.userId === entity.userId && row.idempotencyKey === entity.idempotencyKey)) return Promise.resolve(false);
      if (all.some((row) => row.id === entity.id)) return Promise.reject(new Error(`The ${kind} ${entity.id} exists`));
      all.push({ ...entity });
      return Promise.resolve(true);
    },
    get: (id: string): Promise<T | null> => Promise.resolve(copy(rows().find((row) => row.id === id))),
    findByIdempotencyKey: (userId: string, key: string): Promise<T | null> => Promise.resolve(copy(rows().find((row) => row.userId === userId && row.idempotencyKey === key))),
    save: (entity: T): Promise<void> => {
      const all = rows();
      const index = all.findIndex((row) => row.id === entity.id);
      if (index < 0) return Promise.reject(new Error(`The ${kind} ${entity.id} does not exist`));
      all[index] = { ...entity };
      return Promise.resolve();
    },
    nextPlace: (userId: string, { perUser, perTenant }: UserAndTenantLimits, now: Date): Promise<NextPlace> => {
      // The limit is used up while its n-th latest end is still to come.
      const nthLatestEnd = (some: T[], n: number): Date | null => {
        const ends = some.map((row) => row.createdAt.getTime() + countsFor(row)).filter((end) => end > now.getTime());
        const end = ends.sort((a, b) => b - a)[n - 1];
        return end === undefined ? null : new Date(end);
      };
      const all = rows();
      return Promise.resolve({ user: nthLatestEnd(all.filter((row) => row.userId === userId), perUser), tenant: nthLatestEnd(all, perTenant) });
    },
    /** Rows in `status` whose time is due, by that time then id, at most `limit`. */
    due: (status: T["status"], at: (row: T) => Date | null, now: Date, limit: number): Promise<T[]> => {
      const isDue = (row: T): boolean => {
        const time = at(row);
        return row.status === status && time !== null && time <= now;
      };
      const order = (a: T, b: T): number => (at(a)?.getTime() ?? 0) - (at(b)?.getTime() ?? 0) || a.id.localeCompare(b.id);
      return Promise.resolve(rows().filter(isDue).sort(order).slice(0, limit).map((row) => ({ ...row, tenantId })));
    },
  };
}

function depositRepository(tenant: () => TenantRows, tenantId: string): DepositRepository {
  const { due, insert, ...rows } = movementRows<Deposit>(() => tenant().deposits, tenantId, "deposit", () => 24 * 3_600_000);
  return {
    ...rows,
    insert(deposit) {
      const session = deposit.providerSessionId;
      if (session !== null && tenant().deposits.some((row) => row.providerSessionId === session)) {
        return Promise.reject(new Error("The checkout session belongs to another deposit"));
      }
      return insert(deposit);
    },
    claimDue: (now, limit) => due("pending", (row) => row.nextCheckAt, now, limit),
    countOpen(userId) {
      const open = tenant().deposits.filter((row) => row.status === "pending");
      return Promise.resolve({ user: open.filter((row) => row.userId === userId).length, tenant: open.length });
    },
  };
}

function withdrawalRepository(tenant: () => TenantRows, tenantId: string): WithdrawalRepository {
  const { due, ...rows } = movementRows<Withdrawal>(() => tenant().withdrawals, tenantId, "withdrawal", countsForMs);
  return {
    ...rows,
    claimDebitDue: (now, limit) => due("requested", (row) => row.nextDebitAt, now, limit),
    claimPayoutDue: (now, limit) => due("debited", (row) => row.nextPayoutAt, now, limit),
    listWaiting: (before, limit) =>
      Promise.resolve(
        tenant()
          .withdrawals.filter((row) => (row.status === "failed" && row.updatedAt < before) || (row.status === "debited" && (row.payoutRequestedAt ?? row.createdAt) < before))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .slice(0, limit)
          .map((row) => ({ ...row, tenantId })),
      ),
  };
}

/**
 * The store of the unit tests and of local runs without a database. A transaction works on a copy that replaces the
 * state only when the work succeeds; transactions run one after the other, like rows locked for the whole transaction.
 */
export class MemoryStore implements Store {
  private state = emptyState();
  private tail: Promise<unknown> = Promise.resolve();
  readonly repositories: Repositories = sharedRepositories(() => this.state);

  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return this.inTurn((draft) => work(sharedRepositories(() => draft)));
  }

  tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>): Promise<T> {
    // As in PostgreSQL: an id that is no UUID is refused before anything happens.
    if (!isUuid(tenantId)) return Promise.reject(new Error("A tenant id must be a UUID"));
    const id = tenantId.toLowerCase();
    return withAfterCommit((afterCommit) =>
      this.inTurn((draft) => {
        const tenant = draft.tenants.get(id);
        if (!tenant) throw new TenantNotReady(id);
        return work({ ...sharedRepositories(() => draft), deposits: depositRepository(() => tenant, id), withdrawals: withdrawalRepository(() => tenant, id), afterCommit });
      }),
    );
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  /** A deep copy of everything, for the assertions of tests. */
  snapshot(): MemoryState {
    return structuredClone(this.state);
  }

  /** Runs after everything before it, on a copy that becomes the state when the work succeeds. */
  private inTurn<T>(work: (draft: MemoryState) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const draft = structuredClone(this.state);
      const result = await work(draft);
      this.state = draft;
      return result;
    });
    this.tail = run.catch(() => undefined);
    return run;
  }
}
