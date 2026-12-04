import type { DebitOutcome, DebitRequest, Trading } from "../../usecases/ports.js";

/**
 * Trading's debit in memory, as the proposal describes it, for APP_ENV=local and the tests: idempotent by withdrawal
 * id, insufficient when the credits are too few. A user nobody set credits for has `defaultCredits`, plenty by default,
 * so a local run can withdraw. Tests break it on purpose: `answerNext` answers instead of trading without touching a
 * balance, `loseNextAnswers` debits and then reports no answer.
 */
export class FakeTrading implements Trading {
  /** Every call, repeats included. */
  readonly requests: DebitRequest[] = [];
  private readonly balances = new Map<string, number>();
  private readonly debited = new Set<string>();
  private readonly scripted: DebitOutcome[] = [];
  private answersToLose = 0;

  constructor(private readonly defaultCredits = 1_000_000) {}

  setCredits(tenantId: string, userId: string, credits: number): void {
    this.balances.set(`${tenantId}/${userId}`, credits);
  }

  creditsOf(tenantId: string, userId: string): number {
    return this.balances.get(`${tenantId}/${userId}`) ?? this.defaultCredits;
  }

  hasDebited(withdrawalId: string): boolean {
    return this.debited.has(withdrawalId);
  }

  answerNext(...outcomes: DebitOutcome[]): void {
    this.scripted.push(...outcomes);
  }

  loseNextAnswers(count = 1): void {
    this.answersToLose += count;
  }

  /** Gives a debited withdrawal's credits back, as trading does after WithdrawalFailed; a second time does nothing. */
  refund(request: Omit<DebitRequest, "correlationId">): void {
    if (!this.debited.delete(request.withdrawalId)) return;
    this.setCredits(request.tenantId, request.userId, this.creditsOf(request.tenantId, request.userId) + request.amount);
  }

  debit(request: DebitRequest): Promise<DebitOutcome> {
    this.requests.push({ ...request });
    const scripted = this.scripted.shift();
    if (scripted !== undefined) return Promise.resolve(scripted);
    if (!this.debited.has(request.withdrawalId)) {
      const credits = this.creditsOf(request.tenantId, request.userId);
      if (credits < request.amount) return Promise.resolve({ kind: "insufficient" });
      this.setCredits(request.tenantId, request.userId, credits - request.amount);
      this.debited.add(request.withdrawalId);
    }
    if (this.answersToLose > 0) {
      this.answersToLose -= 1;
      return Promise.resolve({ kind: "unknown", reason: "the answer was lost" });
    }
    return Promise.resolve({ kind: "debited" });
  }
}
