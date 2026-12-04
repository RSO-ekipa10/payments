import { PaymentProviderKeyReused, PaymentProviderUnavailable } from "../../usecases/errors.js";
import type { CreateCheckoutSessionInput, CreatePayoutInput, PaymentProvider, ProviderCheckoutSession, ProviderPayout } from "../../usecases/ports.js";

/** The real provider's default session lifetime. */
const SESSION_TTL_MS = 30 * 60_000;

type Closed = "completed" | "declined" | "expired";

/**
 * The payment provider in memory, for APP_ENV=local and the tests; it keeps what the real one keeps and forgets it all
 * on `restart()`, as the real one does. The tests play the buyer (`pay`, `decline`, `expire`) and the settlement of
 * payouts (`settlePayouts`, failing while `declinePayouts` is on), and break it on purpose: `failNext` throws instead
 * of answering, `loseNextAnswers` does the work and then fails like a timeout after the request was sent.
 */
export class FakePaymentProvider implements PaymentProvider {
  /** Every call by name, in order: "createCheckoutSession", "getPayout", ... */
  readonly calls: string[] = [];
  declinePayouts = false;
  sessionTtlMs: number;
  private sessionById = new Map<string, ProviderCheckoutSession>();
  private payoutById = new Map<string, ProviderPayout>();
  /** Idempotency-Key -> the request's fingerprint and the object it made. */
  private madeBy = new Map<string, { fingerprint: string; id: string }>();
  private failures: Error[] = [];
  private answersToLose = new Map<string, number>();
  private lastId = 0;
  private readonly now: () => Date;

  constructor(options: { now?: () => Date; sessionTtlMs?: number } = {}) {
    this.now = options.now ?? (() => new Date());
    this.sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
  }

  failNext(...errors: Error[]): void {
    this.failures.push(...errors);
  }

  loseNextAnswers(call: keyof PaymentProvider, count = 1): void {
    this.answersToLose.set(call, (this.answersToLose.get(call) ?? 0) + count);
  }

  restart(): void {
    this.sessionById = new Map();
    this.payoutById = new Map();
    this.madeBy = new Map();
  }

  pay(sessionId: string): void {
    this.close(sessionId, "completed");
  }

  decline(sessionId: string): void {
    this.close(sessionId, "declined");
  }

  expire(sessionId: string): void {
    this.close(sessionId, "expired");
  }

  settlePayouts(): void {
    for (const payout of this.payoutById.values()) {
      if (payout.status !== "pending") continue;
      const settled: ProviderPayout = this.declinePayouts ? { ...payout, status: "failed", failureReason: "declined" } : { ...payout, status: "paid" };
      this.payoutById.set(payout.id, settled);
    }
  }

  sessions(): ProviderCheckoutSession[] {
    return [...this.sessionById.values()];
  }

  payouts(): ProviderPayout[] {
    return [...this.payoutById.values()];
  }

  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<ProviderCheckoutSession> {
    return this.answer("createCheckoutSession", () => {
      const { depositId, tenantId, amount, successUrl, cancelUrl } = input;
      const earlier = this.earlier(`session:${depositId}`, [amount, tenantId, successUrl, cancelUrl], this.sessionById);
      if (earlier !== undefined) return earlier;
      const id = this.nextId("cs");
      const session: ProviderCheckoutSession = {
        id,
        url: `http://localhost:8080/checkout/${id}`,
        status: "open",
        amount,
        expiresAt: new Date(this.now().getTime() + this.sessionTtlMs),
        metadata: { tenantId, depositId },
      };
      this.sessionById.set(id, session);
      this.remember(`session:${depositId}`, [amount, tenantId, successUrl, cancelUrl], id);
      return session;
    });
  }

  getCheckoutSession(id: string): Promise<ProviderCheckoutSession | null> {
    return this.answer("getCheckoutSession", () => {
      const session = this.sessionById.get(id);
      if (session === undefined) return null;
      // Like the real one: an open session past its end turns expired when it is read.
      if (session.status === "open" && session.expiresAt !== null && session.expiresAt <= this.now()) {
        const expired: ProviderCheckoutSession = { ...session, status: "expired" };
        this.sessionById.set(id, expired);
        return expired;
      }
      return session;
    });
  }

  createPayout(input: CreatePayoutInput): Promise<ProviderPayout> {
    return this.answer("createPayout", () => {
      const { withdrawalId, tenantId, userId, amount } = input;
      const earlier = this.earlier(`payout:${withdrawalId}`, [amount, tenantId, userId], this.payoutById);
      if (earlier !== undefined) return earlier;
      const id = this.nextId("po");
      const payout: ProviderPayout = { id, status: "pending", amount, destination: userId, metadata: { tenantId, withdrawalId }, failureReason: null };
      this.payoutById.set(id, payout);
      this.remember(`payout:${withdrawalId}`, [amount, tenantId, userId], id);
      return payout;
    });
  }

  getPayout(id: string): Promise<ProviderPayout | null> {
    return this.answer("getPayout", () => this.payoutById.get(id) ?? null);
  }

  private answer<T>(call: keyof PaymentProvider, work: () => T): Promise<T> {
    this.calls.push(call);
    try {
      const failure = this.failures.shift();
      if (failure !== undefined) throw failure;
      const result = work();
      const toLose = this.answersToLose.get(call) ?? 0;
      if (toLose > 0) {
        this.answersToLose.set(call, toLose - 1);
        throw new PaymentProviderUnavailable(`The answer to ${call} timed out`);
      }
      return Promise.resolve(result);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** What an earlier call with this key made, as it is now; KeyReused when that call had another body. */
  private earlier<T>(key: string, request: unknown[], objects: ReadonlyMap<string, T>): T | undefined {
    const made = this.madeBy.get(key);
    if (made === undefined) return undefined;
    if (made.fingerprint !== JSON.stringify(request)) throw new PaymentProviderKeyReused("The Idempotency-Key came before with another body");
    return objects.get(made.id);
  }

  private remember(key: string, request: unknown[], id: string): void {
    this.madeBy.set(key, { fingerprint: JSON.stringify(request), id });
  }

  private nextId(prefix: "cs" | "po"): string {
    this.lastId += 1;
    return `${prefix}_${String(this.lastId).padStart(24, "0")}`;
  }

  private close(sessionId: string, status: Closed): void {
    const session = this.sessionById.get(sessionId);
    if (session === undefined) throw new Error(`No checkout session ${sessionId}`);
    if (session.status !== "open") throw new Error(`The checkout session ${sessionId} is ${session.status}, not open`);
    this.sessionById.set(sessionId, { ...session, status });
  }
}
