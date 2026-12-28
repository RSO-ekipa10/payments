import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResilienceSettings } from "../../src/adapters/http/resilience.js";
import { PaymentProviderClient } from "../../src/adapters/provider/payment-provider-client.js";
import { TradingClient } from "../../src/adapters/trading/trading-client.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { TradingUnavailable } from "../../src/usecases/errors.js";
import { checkDeposits, retryDebits, sendPayouts } from "../../src/usecases/jobs.js";
import type { PaymentsDeps } from "../../src/usecases/ports.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { TENANT_A, TENANT_B, tenantCaller } from "../support/harness.js";
import { setupSaga } from "../support/saga.js";
import type { Saga } from "../support/saga.js";

// The use cases over the real clients, whose policy refuses a call before anything is sent: whatever was stored by then
// has to be something the user or a job can go on from, and the other side has to see one key per deposit or withdrawal.

/** The provider's and trading's HTTP sides, idempotent by key. */
class Remote {
  /** Path and Idempotency-Key of every request that got here. */
  readonly requests: { path: string; key: string | null }[] = [];
  down = false;
  /** Set while a request is held: lets it end. */
  letGo: (() => void) | null = null;
  holdNext = false;
  private readonly made = new Map<string, Record<string, unknown>>();

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname: path } = new URL(request.url);
    const key = request.headers.get("idempotency-key");
    this.requests.push({ path, key });
    if (this.holdNext) {
      this.holdNext = false;
      await new Promise<void>((resolve) => (this.letGo = resolve));
      this.letGo = null;
    }
    if (this.down) return new Response(null, { status: 503 });
    if (path === "/v1/internal/debits") return Response.json({ status: "debited" });
    if (key === null) {
      const found = [...this.made.values()].find((object) => path.endsWith(String(object["id"])));
      return found === undefined ? new Response(null, { status: 404 }) : Response.json(found);
    }
    const { amount, destination, metadata } = (await request.json()) as Record<string, unknown>;
    const id = `${path.includes("payouts") ? "po" : "cs"}_${this.made.size + 1}`;
    const object = this.made.get(key) ?? { id, url: `http://pay.example/${id}`, status: path.includes("payouts") ? "pending" : "open", amount, destination, metadata };
    this.made.set(key, object);
    return Response.json(object, { status: 201 });
  };

  settle(key: string, status: string): string {
    const object = this.made.get(key)!;
    object["status"] = status;
    return String(object["id"]);
  }
}

const OPEN_MS = 20;

/** Two ways for the policy to refuse the next call. `block` returns what makes the way free again. */
const OBSTACLES: [name: string, settings: ResilienceSettings, block: (remote: Remote, call: () => Promise<unknown>) => Promise<() => Promise<unknown>>][] = [
  [
    "the limit on calls at the same time",
    { maxConcurrent: 1 },
    (remote, call) => {
      remote.holdNext = true;
      const held = call().catch(() => undefined);
      return Promise.resolve(async () => {
        remote.letGo?.();
        await held;
      });
    },
  ],
  [
    "an open circuit",
    { attempts: 1, breakerAfter: 1, breakerOpenMs: OPEN_MS },
    async (remote, call) => {
      remote.down = true;
      await call().catch(() => undefined);
      remote.down = false;
      return () => new Promise((resolve) => setTimeout(resolve, OPEN_MS + 5));
    },
  ],
];

describe.each(OBSTACLES)("a call refused by %s", (_name, settings, block) => {
  let saga: Saga;
  let deps: PaymentsDeps;
  let remote: Remote;
  let blockProvider: () => Promise<() => Promise<unknown>>;
  let blockTrading: () => Promise<() => Promise<unknown>>;

  beforeEach(async () => {
    saga = await setupSaga();
    remote = new Remote();
    const common = { ...settings, fetch: remote.fetch };
    const provider = new PaymentProviderClient({ baseUrl: "http://provider.test", apiKey: "only-in-tests", ...common });
    const trading = new TradingClient({ baseUrl: "http://trading.test", tokens: { token: () => Promise.resolve("t"), forget: () => undefined }, ...common });
    deps = { ...saga.deps, provider, trading };
    blockProvider = () => block(remote, () => provider.getPayout("another"));
    blockTrading = () => block(remote, () => trading.debit({ withdrawalId: "another", tenantId: "t", userId: "u", amount: 1 }));
  });

  const keysOf = (path: string) => remote.requests.filter((request) => request.path === path && request.key !== "another").map((request) => request.key);
  const deposit = () => createDeposit(deps, tenantCaller(), { idempotencyKey: "deposit", amount: 500 });
  const withdraw = (idempotencyKey: string) => requestWithdrawal(deps, tenantCaller(), { idempotencyKey, amount: 300 });

  it("leaves a deposit waiting: 503, and the user's same key finishes it", async () => {
    const unblock = await blockProvider();
    await expect(deposit()).rejects.toMatchObject({ kind: "unavailable", code: "provider_unavailable", retryAfterSeconds: 10 });
    expect(saga.deposits()).toEqual([expect.objectContaining({ status: "pending", providerSessionId: null })]);
    expect(keysOf("/v1/checkout-sessions")).toEqual([]);
    await unblock();

    const { deposit: finished } = await deposit();

    expect(finished).toMatchObject({ status: "pending", checkoutUrl: expect.stringContaining("http://pay.example/") });
    expect(saga.deposits()).toEqual([finished]);
    expect(keysOf("/v1/checkout-sessions")).toEqual([finished.id]);
  });

  it("leaves a deposit waiting for the job too, which itself only waits longer when it is refused", async () => {
    let unblock = await blockProvider();
    await deposit().catch(() => undefined);
    saga.clock.advanceMs(60_000);
    await checkDeposits(deps, 10);
    expect(saga.deposits()[0]).toMatchObject({ status: "pending", checkAttempts: 1, nextCheckAt: new Date(saga.clock.now().getTime() + 5000) });
    await unblock();

    saga.clock.advanceMs(5000);
    await checkDeposits(deps, 10);

    expect(saga.deposits()[0]?.providerSessionId).not.toBeNull();
    expect(keysOf("/v1/checkout-sessions")).toEqual([saga.deposits()[0]?.id]);

    // Paid, but neither its webhook nor the job's look gets through: it still ends as paid.
    const sessionId = remote.settle(saga.deposits()[0]!.id, "completed");
    const event = { id: "evt_1", type: "checkout.session.completed", objectKind: "checkout_session" as const, objectId: sessionId, correlationId: "hook" };
    unblock = await blockProvider();
    await expect(handleProviderEvent(deps, event)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(saga.providerEvents()).toEqual([]);
    await unblock();
    await expect(handleProviderEvent(deps, event)).resolves.toBe("processed");
    expect(saga.deposits()[0]?.status).toBe("succeeded");
  });

  it("rejects a withdrawal whose debit was never sent, for good, and a new key makes another", async () => {
    const unblock = await blockTrading();
    const refused = await withdraw("first").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TradingUnavailable);
    expect(refused).toMatchObject({ retryAfterSeconds: 10, withdrawalId: saga.withdrawals()[0]?.id });
    expect(saga.withdrawals()).toEqual([expect.objectContaining({ status: "rejected", reason: "trading_unavailable" })]);
    await unblock();

    // Nothing asks trading for the rejected one any more: not the same key, not the job.
    await expect(withdraw("first")).rejects.toBeInstanceOf(TradingUnavailable);
    saga.clock.advanceMs(3_600_000);
    await expect(retryDebits(deps, 10)).resolves.toBe(0);
    expect(keysOf("/v1/internal/debits")).toEqual([]);

    const { withdrawal } = await withdraw("second");
    expect(withdrawal.status).toBe("debited");
    expect(keysOf("/v1/internal/debits")).toEqual([withdrawal.id]);
  });

  it("keeps a withdrawal requested when the job's debit is refused, and debits it later under the same id", async () => {
    // Without an answer to the request's own debit, trading may have made it.
    const { withdrawal } = await requestWithdrawal({ ...deps, trading: { debit: () => Promise.resolve({ kind: "unknown", reason: "timeout" }) } }, tenantCaller(), {
      idempotencyKey: "w",
      amount: 300,
    });
    const unblock = await blockTrading();
    saga.clock.advanceMs(2000);
    await retryDebits(deps, 10);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "requested", debitAttempts: 2, lastError: expect.stringContaining("nothing was sent") });
    expect(keysOf("/v1/internal/debits")).toEqual([]);
    await unblock();

    saga.clock.advanceMs(4000);
    await retryDebits(deps, 10);

    expect(saga.withdrawals()[0]?.status).toBe("debited");
    expect(keysOf("/v1/internal/debits")).toEqual([withdrawal.id]);
  });

  it("keeps a payout in the job's queue, with the credits debited, and sends it later under the withdrawal's id", async () => {
    const { withdrawal } = await withdraw("w");
    const unblock = await blockProvider();
    await sendPayouts(deps, 10);
    expect(saga.withdrawals()[0]).toMatchObject({ status: "debited", payoutAttempts: 1, nextPayoutAt: new Date(saga.clock.now().getTime() + 5000), providerPayoutId: null });
    expect(saga.outbox()).toEqual([]);
    expect(keysOf("/v1/payouts")).toEqual([]);
    await unblock();

    saga.clock.advanceMs(5000);
    await sendPayouts(deps, 10);
    remote.settle(withdrawal.id, "paid");
    saga.clock.advanceMs(10_000);
    await sendPayouts(deps, 10);

    expect(saga.withdrawals()[0]?.status).toBe("paid_out");
    expect(keysOf("/v1/payouts")).toEqual([withdrawal.id]);
  });
});

describe("an organization with many calls to a side that does not answer", () => {
  it("gets no more than its share, and the others go on", async () => {
    const saga = await setupSaga();
    const waiting: (() => void)[] = [];
    let slow = true;
    const answers: typeof fetch = async (input, init) => {
      if (slow) await new Promise<void>((resolve) => waiting.push(resolve));
      return new Remote().fetch(input, init);
    };
    const common = { fetch: answers, maxConcurrent: 4, maxConcurrentPerTenant: 2 };
    const provider = new PaymentProviderClient({ baseUrl: "http://provider.test", apiKey: "only-in-tests", ...common });
    const trading = new TradingClient({ baseUrl: "http://trading.test", tokens: { token: () => Promise.resolve("t"), forget: () => undefined }, ...common });
    const deps = { ...saga.deps, provider, trading };
    const deposit = (n: number, tenantId: string) => createDeposit(deps, tenantCaller(`user-${n}`, tenantId), { idempotencyKey: `d-${n}`, amount: 500 });
    const withdraw = (n: number, tenantId: string) => requestWithdrawal(deps, tenantCaller(`user-${n}`, tenantId), { idempotencyKey: `w-${n}`, amount: 300 });

    const busy = [deposit(1, TENANT_A), deposit(2, TENANT_A), withdraw(1, TENANT_A), withdraw(2, TENANT_A)];
    await vi.waitFor(() => expect(waiting).toHaveLength(4));
    await expect(deposit(3, TENANT_A)).rejects.toMatchObject({ code: "provider_unavailable" });
    await expect(withdraw(3, TENANT_A)).rejects.toMatchObject({ code: "trading_unavailable" });

    slow = false;
    await expect(deposit(4, TENANT_B)).resolves.toMatchObject({ deposit: { status: "pending", checkoutUrl: expect.stringContaining("http://pay.example/") } });
    await expect(withdraw(4, TENANT_B)).resolves.toMatchObject({ withdrawal: { status: "debited" } });

    for (const answer of waiting) answer();
    await Promise.all(busy);
    await expect(deposit(3, TENANT_A)).resolves.toMatchObject({ deposit: { status: "pending" } });
  });
});
