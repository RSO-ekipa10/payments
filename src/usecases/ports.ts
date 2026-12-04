import type { ReceivedEvent } from "../domain/consumed-events.js";
import type { Deposit } from "../domain/deposit.js";
import type { CloudEvent } from "../domain/events.js";
import type { Withdrawal } from "../domain/withdrawal.js";

// Ports: everything a use case needs from the outside world, as interfaces; the adapters implement them (ADR-001).
// The data is in two places: the shared schema (outbox, inbox, provider events, tenant registry) and one schema per
// tenant (deposits, withdrawals). A use case reaches a tenant's rows only through `Store.tenantTransaction`, which picks
// the schema from the tenant id in one place of the adapter; no use case ever names a schema.

/** Who acts, and in which request: what the events a use case writes carry along. */
export interface Caller {
  userId: string;
  correlationId: string;
  /** The request that caused the work; it becomes the events' causationid. */
  causationId: string;
}

export interface OutboxMessage {
  /** The event's id, which the broker also drops repeats by. */
  id: string;
  aggregateId: string;
  /** The NATS subject. */
  subject: string;
  type: string;
  /** The whole CloudEvent. */
  payload: CloudEvent<unknown>;
  createdAt: Date;
}

export interface OutboxRow extends OutboxMessage {
  publishedAt: Date | null;
  attempts: number;
  lastError: string | null;
}

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  /**
   * Unpublished rows, oldest first, locked until the transaction ends; none while another transaction has a claim, so
   * one relay publishes at a time and a tenant's events keep their order across replicas. Inside a transaction only.
   */
  claimBatch(limit: number): Promise<OutboxRow[]>;
  markPublished(id: string, at: Date): Promise<void>;
  /** Counts a failed attempt and keeps its error; the row stays unpublished. */
  markFailed(id: string, error: string): Promise<void>;
  /** Deletes the rows published before `olderThan`, never an unpublished one; returns how many went. */
  purgePublished(olderThan: Date): Promise<number>;
}

/** Consumed events (ADR-053): an id is recorded in the transaction of the change it caused. */
export interface InboxRepository {
  /** False when the consumer had the event already: the redelivery must change nothing. */
  markProcessed(consumer: string, event: { id: string; type: string }, at: Date): Promise<boolean>;
  /** Deletes the records older than `olderThan`; returns how many went. */
  purgeProcessed(olderThan: Date): Promise<number>;
}

/** The payment provider's webhooks that were handled; it delivers at least once. */
export interface ProviderEventRepository {
  /** False when the event was handled before: the redelivery must change nothing. */
  markReceived(event: { id: string; type: string; objectId: string }, at: Date): Promise<boolean>;
  purgeReceived(olderThan: Date): Promise<number>;
}

/** The tenants that have a schema. */
export interface TenantRegistryRepository {
  /** Every tenant with a schema, for the jobs that go through all of them. */
  list(): Promise<string[]>;
  exists(tenantId: string): Promise<boolean>;
  /**
   * Gives the tenant its schema with every tenant migration, and registers it; harmless to repeat. Inside a transaction
   * only, since the lock and the DDL belong to it: the TenantCreated use case calls it after `inbox.markProcessed`.
   */
  provision(tenantId: string, at: Date): Promise<void>;
}

export interface DepositRepository {
  /** False, with nothing stored, when the user has used this Idempotency-Key already: read that deposit instead. */
  insert(deposit: Deposit): Promise<boolean>;
  /** `forUpdate` locks the row until the transaction ends: the webhook and the jobs take one deposit at a time. */
  get(id: string, options?: { forUpdate?: boolean }): Promise<Deposit | null>;
  findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<Deposit | null>;
  /** Writes what can change: status, session, failure, the jobs' bookkeeping, times. Fails when the row is gone. */
  save(deposit: Deposit): Promise<void>;
  /**
   * Pending deposits whose next look is due, oldest first, locked until the transaction ends; rows another
   * transaction holds are skipped, so two instances never look at the same deposit.
   */
  claimDue(now: Date, limit: number): Promise<Deposit[]>;
}

export interface WithdrawalRepository {
  /** False, with nothing stored, when the user has used this Idempotency-Key already. */
  insert(withdrawal: Withdrawal): Promise<boolean>;
  get(id: string, options?: { forUpdate?: boolean }): Promise<Withdrawal | null>;
  findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<Withdrawal | null>;
  /** Writes what can change. Fails when the row is gone. */
  save(withdrawal: Withdrawal): Promise<void>;
  /** Requested withdrawals whose debit is due, claimed like `DepositRepository.claimDue`. */
  claimDebitDue(now: Date, limit: number): Promise<Withdrawal[]>;
  /** Debited withdrawals whose payout step is due, claimed the same way. */
  claimPayoutDue(now: Date, limit: number): Promise<Withdrawal[]>;
}

/** The repositories of the shared schema. */
export interface Repositories {
  outbox: OutboxRepository;
  inbox: InboxRepository;
  providerEvents: ProviderEventRepository;
  tenants: TenantRegistryRepository;
}

/** The shared repositories, plus the deposits and withdrawals of one tenant. */
export interface TenantRepositories extends Repositories {
  deposits: DepositRepository;
  withdrawals: WithdrawalRepository;
}

export interface Store {
  /** The shared repositories outside a transaction: each call stands alone. */
  readonly repositories: Repositories;
  /** Whatever the work does through the repositories it gets commits together, or not at all. */
  transaction<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
  /**
   * The same with one tenant's deposits and withdrawals. TenantNotReady when the tenant has no schema yet; an id that is
   * no UUID is refused before any statement runs.
   */
  tenantTransaction<T>(tenantId: string, work: (repositories: TenantRepositories) => Promise<T>): Promise<T>;
  /** A cheap round trip, for readiness. */
  ping(): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** A UUIDv7. */
  newId(): string;
}

/** The broker, as the outbox relay uses it. The message id lets the broker drop a repeated publish. */
export interface EventPublisher {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string): Promise<void>;
}

/**
 * Handles one consumed event: resolves once the change and its inbox record are committed (the consumer acknowledges
 * only then), throws to have it delivered again, and throws UnprocessableEvent for an event that can never be handled.
 */
export type ConsumedEventHandler = (event: ReceivedEvent) => Promise<void>;

/** Settings that change while the service runs (ADR-037), read anew each time they are needed. */
export interface RuntimeSettings {
  /** Payments declines new payouts itself, to show the refund path of the saga. */
  forcePayoutFailure(): boolean;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
}
