import type { ReceivedEvent } from "../domain/consumed-events.js";
import type { Deposit } from "../domain/deposit.js";
import type { CloudEvent } from "../domain/events.js";
import type { ExchangeRates } from "../domain/exchange-rates.js";
import type { Withdrawal } from "../domain/withdrawal.js";
import type { FlagName } from "./flags.js";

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
  /** The trace of the work that wrote the row, which the store notes by itself; null when there was none. */
  traceparent: string | null;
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
  /** When the oldest unpublished row was written; null when none waits. */
  oldestWaiting(): Promise<Date | null>;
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

/** When one more fits into the limits per day of the user and of the whole tenant again; null where it fits now. */
export interface NextPlace {
  user: Date | null;
  tenant: Date | null;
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
  /**
   * How many deposits are pending, the user's own and the whole tenant's. Until the transaction ends nobody else of the
   * tenant gets an answer, so requests at the same moment cannot all count the same number and pass the limit together.
   */
  countOpen(userId: string): Promise<{ user: number; tenant: number }>;
  /** Every deposit counts for 24 hours, whatever became of it; one count at a time in a tenant, like `countOpen`. */
  nextPlace(userId: string, limits: UserAndTenantLimits, now: Date): Promise<NextPlace>;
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
  /** The oldest that wait since before `before`: failed ones for trading's refund, debited ones for the payout, since it was asked for. */
  listWaiting(before: Date, limit: number): Promise<Withdrawal[]>;
  /** Like the deposits' one, the rejected ones included; each counts for `countsForMs`. */
  nextPlace(userId: string, limits: UserAndTenantLimits, now: Date): Promise<NextPlace>;
}

/** The last exchange rates; only the newest are kept. */
export interface ExchangeRateRepository {
  latest(): Promise<ExchangeRates | null>;
  /** Replaces the stored ones, unless those were published later. */
  save(rates: ExchangeRates): Promise<void>;
}

/** The repositories of the shared schema. */
export interface Repositories {
  outbox: OutboxRepository;
  inbox: InboxRepository;
  providerEvents: ProviderEventRepository;
  tenants: TenantRegistryRepository;
  exchangeRates: ExchangeRateRepository;
}

/** The shared repositories, plus the deposits and withdrawals of one tenant. */
export interface TenantRepositories extends Repositories {
  deposits: DepositRepository;
  withdrawals: WithdrawalRepository;
  /** Runs `work` once the transaction has committed, never when it was rolled back: for what no rollback takes back. */
  afterCommit(work: () => void): void;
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

/**
 * The broker, as the outbox relay uses it. The message id lets the broker drop a repeated publish; `headers` go with the
 * message, beside the event.
 */
export interface EventPublisher {
  publish(subject: string, event: CloudEvent<unknown>, messageId: string, headers?: Readonly<Record<string, string>>): Promise<void>;
}

/**
 * Handles one consumed event: resolves once the change and its inbox record are committed (the consumer acknowledges
 * only then), throws to have it delivered again, and throws UnprocessableEvent for an event that can never be handled.
 */
export type ConsumedEventHandler = (event: ReceivedEvent) => Promise<void>;

// The payment provider (its contract: payment-provider/contracts/README.md). It keeps everything in memory, so a session
// or payout it once made can be unknown later; the getters answer null then.

export type CheckoutSessionStatus = "open" | "completed" | "declined" | "expired";
export type PayoutStatus = "pending" | "paid" | "failed";

export interface ProviderCheckoutSession {
  id: string;
  /** The buyer's payment page. */
  url: string;
  status: CheckoutSessionStatus;
  amount: number;
  /** When the provider lets an open session run out; null when it did not say or said nonsense. */
  expiresAt: Date | null;
  /** What payments sent along, back unchanged. */
  metadata: Readonly<Record<string, string>>;
}

export interface ProviderPayout {
  id: string;
  status: PayoutStatus;
  amount: number;
  destination: string;
  metadata: Readonly<Record<string, string>>;
  /** Set only for a failed payout, e.g. "declined" from the provider's test mode. */
  failureReason: string | null;
}

export interface CreateCheckoutSessionInput {
  /** The Idempotency-Key as well: a repeat after a lost answer gets the same session. */
  depositId: string;
  tenantId: string;
  amount: number;
  /** From the configuration only: the provider redirects the buyer there, so a URL from a request would be an open redirect. */
  successUrl: string;
  cancelUrl: string;
}

export interface CreatePayoutInput {
  /** The Idempotency-Key as well: a repeat can never pay twice. */
  withdrawalId: string;
  tenantId: string;
  /** The payout's destination: the user id stands in for bank details. */
  userId: string;
  amount: number;
}

/**
 * Throws PaymentProviderUnavailable for anything that may pass later, PaymentProviderRejected for a 4xx (repeating
 * the call does not help), and its subclass PaymentProviderKeyReused when the Idempotency-Key came with another body.
 */
export interface PaymentProvider {
  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<ProviderCheckoutSession>;
  getCheckoutSession(id: string): Promise<ProviderCheckoutSession | null>;
  createPayout(input: CreatePayoutInput): Promise<ProviderPayout>;
  /** Null for a payout the provider no longer knows: it is lost and counts as failed. */
  getPayout(id: string): Promise<ProviderPayout | null>;
}

/** An outside service that knows the exchange rates of the euro. Throws when it has none to give. */
export interface ExchangeRateSource {
  latest(): Promise<ExchangeRates>;
}

// Trading's debit, over REST (contracts/trading-debit.openapi.yaml) or gRPC (contracts/external/trading-debit.proto),
// idempotent by withdrawal id: payments repeats it until trading answers for good.

export interface DebitRequest {
  /** Also the debit's idempotency key. */
  withdrawalId: string;
  tenantId: string;
  userId: string;
  amount: number;
  /** Ties trading's log lines of the call to ours; not part of the debit. */
  correlationId?: string;
}

/**
 * - debited: the credits are taken, by this call or an earlier one with the same withdrawal id.
 * - insufficient: too few credits; final.
 * - not_sent: refused before anything was sent, since a circuit (trading's, or that of the service token) was open, too
 *   many calls were under way, or the request is none trading could take.
 * - unknown: no final answer (timeout, a failing trading, no service token or a refused one, an answer the contract does
 *   not know). The call may have reached trading, so the debit is repeated with the same withdrawal id later.
 */
export type DebitOutcome = { kind: "debited" } | { kind: "insufficient" } | { kind: "not_sent"; reason: string } | { kind: "unknown"; reason: string };

/** Never throws: every failure is one of the outcomes. */
export interface Trading {
  debit(request: DebitRequest): Promise<DebitOutcome>;
}

/** Settings that change while the service runs (ADR-037), read anew each time they are needed. */
export interface RuntimeSettings {
  /** Payments declines new payouts itself, to show the refund path of the saga. */
  forcePayoutFailure(): boolean;
}

/** Whom a flag is asked for: both from the verified token, never from the request. */
export interface FlagSubject {
  tenantId: string;
  userId: string;
}

/** The switches of the service (ADR-073), asked anew each time they are needed. */
export interface FeatureFlags {
  /** Is it on for this user in this organization? Never rejects: what cannot be decided is the flag's default. */
  isOn(flag: FlagName, subject: FlagSubject): Promise<boolean>;
}

/** expired: the buyer never paid. failed: they declined, or the provider was never reached. */
export type DepositOutcome = "started" | "paid" | "expired" | "failed";
/** One that ends well is requested and paid. After a failed payout it is refunded, once trading has given the credits back. */
export type WithdrawalOutcome = "requested" | "rejected" | "paid" | "refunded";

/**
 * What happened to deposits and withdrawals, counted where it is decided and once it has committed. A repeated request,
 * webhook, event or job decides nothing, so it counts nothing.
 */
export interface MoneyCounters {
  deposit(outcome: DepositOutcome, amount: number): void;
  withdrawal(outcome: WithdrawalOutcome, amount: number): void;
  /** A new one was refused because its flag is off. */
  refused(flag: FlagName): void;
}

export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

/** The traces (ADR-072), for what goes on after the answer: a deposit or withdrawal keeps the one of its request. */
export interface Traces {
  /** What to keep; null outside a trace. */
  current(): string | null;
  /** Runs a step of the work in the trace that was kept, and simply runs it when none was or when it is in one already. */
  resume<T>(kept: { tenantId: string; traceparent: string | null }, step: string, work: () => Promise<T>): Promise<T>;
}

export interface UseCaseDeps {
  store: Store;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  counters: MoneyCounters;
  traces: Traces;
}

/** Where the payment page sends the buyer back: settings, never anything from a request. */
export interface CheckoutUrls {
  successUrl: string;
  cancelUrl: string;
}

/** A limit for each user and one for the whole organization. */
export interface UserAndTenantLimits {
  perUser: number;
  perTenant: number;
}

/** What the money use cases and the background jobs need on top. */
export interface PaymentsDeps extends UseCaseDeps {
  provider: PaymentProvider;
  trading: Trading;
  settings: RuntimeSettings;
  flags: FeatureFlags;
  checkout: CheckoutUrls;
  /** How many deposits may be pending at once: each keeps a session open at the provider, which has room for so many only. */
  openDeposits: UserAndTenantLimits;
  /** How many deposits, and as many withdrawals, may be made in 24 hours, however they end. */
  perDay: UserAndTenantLimits;
}
