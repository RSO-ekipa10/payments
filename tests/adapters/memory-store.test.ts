import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { newDeposit, succeedDeposit } from "../../src/domain/deposit.js";
import type { Deposit } from "../../src/domain/deposit.js";
import { markDebited, newWithdrawal } from "../../src/domain/withdrawal.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { TENANT_A, TENANT_B } from "../support/harness.js";

const NOW = new Date("2026-11-01T10:00:00.000Z");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const id = (n: number) => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;

const deposit = (n: number, fields: { userId?: string; key?: string; now?: Date; tenantId?: string } = {}): Deposit =>
  newDeposit({
    id: id(n),
    tenantId: fields.tenantId ?? TENANT_A,
    userId: fields.userId ?? "user-1",
    amount: 500,
    idempotencyKey: fields.key ?? `key-${n}`,
    requestHash: "h",
    correlationId: "corr-1",
    now: fields.now ?? NOW,
  });
const withdrawal = (n: number, now = NOW) => newWithdrawal({ id: id(n), tenantId: TENANT_A, userId: "user-1", amount: 300, idempotencyKey: `w-${n}`, requestHash: "h", correlationId: "corr-1", now });

async function storeWith(...tenants: string[]): Promise<MemoryStore> {
  const store = new MemoryStore();
  for (const tenant of tenants) await store.transaction((r) => r.tenants.provision(tenant, NOW));
  return store;
}

describe("MemoryStore: tenants", () => {
  it("refuses a tenant without a schema with TenantNotReady, and an id that is no UUID with an error", async () => {
    const store = await storeWith(TENANT_A);
    await expect(store.tenantTransaction(TENANT_B, () => Promise.resolve())).rejects.toBeInstanceOf(TenantNotReady);
    await expect(store.tenantTransaction("acme", () => Promise.resolve())).rejects.toThrow("UUID");
    await expect(store.transaction((r) => r.tenants.provision("acme", NOW))).rejects.toThrow("UUID");
    await expect(store.tenantTransaction(TENANT_A.toUpperCase(), () => Promise.resolve("in"))).resolves.toBe("in");
  });

  it("provisions a tenant once, however often, and lists every tenant in order", async () => {
    const store = await storeWith(TENANT_B, TENANT_A, TENANT_A.toUpperCase());

    await expect(store.repositories.tenants.list()).resolves.toEqual([TENANT_A, TENANT_B]);
    await expect(store.repositories.tenants.exists(TENANT_A.toUpperCase())).resolves.toBe(true);
    await expect(store.repositories.tenants.exists("acme")).resolves.toBe(false);
  });

  it("keeps one tenant's rows away from another's, even with the same ids and keys", async () => {
    const store = await storeWith(TENANT_A, TENANT_B);
    await store.tenantTransaction(TENANT_A, (r) => r.deposits.insert(deposit(1)));

    await expect(store.tenantTransaction(TENANT_B, (r) => r.deposits.get(id(1)))).resolves.toBeNull();
    await expect(store.tenantTransaction(TENANT_B, (r) => r.deposits.insert(deposit(1, { tenantId: TENANT_B })))).resolves.toBe(true);
    await expect(store.tenantTransaction(TENANT_B, (r) => r.deposits.get(id(1)))).resolves.toMatchObject({ tenantId: TENANT_B });
  });

  it("rolls the whole transaction back when the work throws: inbox, outbox and the tenant's rows", async () => {
    const store = await storeWith(TENANT_A);
    const before = store.snapshot();

    await expect(
      store.tenantTransaction(TENANT_A, async (r) => {
        await r.inbox.markProcessed("c", { id: "e-1", type: "t" }, NOW);
        await r.deposits.insert(deposit(1));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(store.snapshot()).toEqual(before);
  });

  it("runs what waits for the commit once the change can be read, and not at all when the work throws", async () => {
    const store = await storeWith(TENANT_A);
    const stored: (number | undefined)[] = [];
    const insert = (n: number, fail: boolean) =>
      store.tenantTransaction(TENANT_A, async (r) => {
        r.afterCommit(() => stored.push(store.snapshot().tenants.get(TENANT_A)?.deposits.length));
        await r.deposits.insert(deposit(n));
        if (fail) throw new Error("boom");
      });

    await expect(insert(1, true)).rejects.toThrow("boom");
    expect(stored).toEqual([]);
    await insert(2, false);
    expect(stored).toEqual([1]);
  });

  it("runs transactions one after the other", async () => {
    const store = await storeWith(TENANT_A);
    const order: string[] = [];
    await Promise.all([
      store.transaction(async () => {
        order.push("first starts");
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push("first ends");
      }),
      store.tenantTransaction(TENANT_A, () => Promise.resolve(void order.push("second"))),
    ]);
    expect(order).toEqual(["first starts", "first ends", "second"]);
  });
});

describe("MemoryStore: inbox, provider events and outbox", () => {
  it("records an event once per consumer, and purges what is older than the cutoff", async () => {
    const store = await storeWith();
    const { inbox } = store.repositories;
    await expect(inbox.markProcessed("tenant-created", { id: "e-1", type: "t" }, NOW)).resolves.toBe(true);
    await expect(inbox.markProcessed("tenant-created", { id: "e-1", type: "t" }, NOW)).resolves.toBe(false);
    await expect(inbox.markProcessed("refunds", { id: "e-1", type: "t" }, minutes(5))).resolves.toBe(true);

    await expect(inbox.purgeProcessed(minutes(1))).resolves.toBe(1);
    expect(store.snapshot().inbox.map((row) => row.consumer)).toEqual(["refunds"]);
  });

  it("records a provider event once, and purges old ones", async () => {
    const store = await storeWith();
    const events = store.repositories.providerEvents;
    await expect(events.markReceived({ id: "evt_1", type: "checkout_session.completed", objectId: "cs_1" }, NOW)).resolves.toBe(true);
    await expect(events.markReceived({ id: "evt_1", type: "checkout_session.completed", objectId: "cs_1" }, NOW)).resolves.toBe(false);
    await expect(events.purgeReceived(minutes(1))).resolves.toBe(1);
  });

  it("keeps the newest exchange rates only, also when an older answer comes last", async () => {
    const { exchangeRates } = (await storeWith()).repositories;
    const rates = (usd: number, publishedAt: Date) => ({ rates: { USD: usd, GBP: 0.87, CHF: 0.93 }, publishedAt, nextAt: minutes(60) });
    await expect(exchangeRates.latest()).resolves.toBeNull();

    await exchangeRates.save(rates(1.17, minutes(5)));
    await exchangeRates.save(rates(1.05, NOW));
    await expect(exchangeRates.latest()).resolves.toEqual(rates(1.17, minutes(5)));
    await exchangeRates.save(rates(1.18, minutes(6)));
    await expect(exchangeRates.latest()).resolves.toEqual(rates(1.18, minutes(6)));
  });

  it("hands out unpublished outbox rows oldest first, counts failures and purges only published rows past the cutoff", async () => {
    const store = await storeWith();
    const message = (n: number, at: Date) => ({ id: id(n), aggregateId: "a", subject: "s", type: "t", payload: {} as never, createdAt: at });
    await store.transaction(async (r) => {
      await r.outbox.add(message(2, minutes(2)));
      await r.outbox.add(message(1, minutes(1)));
      await r.outbox.add(message(3, minutes(3)));
    });
    const { outbox } = store.repositories;
    await expect(outbox.oldestWaiting()).resolves.toEqual(minutes(1));
    await outbox.markPublished(id(1), minutes(10));
    await outbox.markFailed(id(2), "broker down");
    await expect(outbox.oldestWaiting()).resolves.toEqual(minutes(2));

    await expect(outbox.claimBatch(5)).resolves.toMatchObject([{ id: id(2), attempts: 1, lastError: "broker down" }, { id: id(3) }]);
    await expect(outbox.purgePublished(minutes(11))).resolves.toBe(1);
    expect(store.snapshot().outbox.map((row) => row.id)).toEqual([id(2), id(3)]);
  });
});

describe("MemoryStore: deposits and withdrawals", () => {
  it("insert once per user and key; another user may use the same key; an id twice is an error", async () => {
    const store = await storeWith(TENANT_A);
    await store.tenantTransaction(TENANT_A, async (r) => {
      expect(await r.deposits.insert(deposit(1))).toBe(true);
      expect(await r.deposits.insert(deposit(2, { key: "key-1" }))).toBe(false);
      expect(await r.deposits.insert(deposit(3, { key: "key-1", userId: "user-2" }))).toBe(true);
      await expect(r.deposits.insert(deposit(1, { key: "another" }))).rejects.toThrow("exists");
      await expect(r.deposits.findByIdempotencyKey("user-2", "key-1")).resolves.toMatchObject({ id: id(3) });
    });
  });

  it("refuse a checkout session that belongs to another deposit", async () => {
    const store = await storeWith(TENANT_A);
    const withSession = (n: number): Deposit => ({ ...deposit(n), providerSessionId: "cs_1", checkoutUrl: "https://pay.example/cs_1" });
    await store.tenantTransaction(TENANT_A, (r) => r.deposits.insert(withSession(1)));

    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.insert(withSession(2)))).rejects.toThrow("another deposit");
  });

  it("save the changed state, refuse a row that is gone, and never share an object with the caller", async () => {
    const store = await storeWith(TENANT_A);
    await store.tenantTransaction(TENANT_A, async (r) => {
      const original = deposit(1);
      await r.deposits.insert(original);
      original.amount = 1;
      const stored = await r.deposits.get(id(1));
      expect(stored?.amount).toBe(500);
      await r.deposits.save(succeedDeposit(stored as Deposit, minutes(1)));
      await expect(r.deposits.save(deposit(9))).rejects.toThrow("does not exist");
    });
    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.get(id(1)))).resolves.toMatchObject({ status: "succeeded" });
  });

  it("claim the due pending deposits, by due time then id, up to the limit", async () => {
    const store = await storeWith(TENANT_A);
    await store.tenantTransaction(TENANT_A, async (r) => {
      await r.deposits.insert(deposit(3, { now: minutes(2) }));
      await r.deposits.insert(deposit(2));
      await r.deposits.insert(deposit(1));
      await r.deposits.insert(succeedDeposit(deposit(4), NOW));
      await r.deposits.insert(deposit(5, { now: minutes(60) }));
    });

    const claimed = await store.tenantTransaction(TENANT_A, (r) => r.deposits.claimDue(minutes(32), 10));
    expect(claimed.map((row) => row.id)).toEqual([id(1), id(2), id(3)]);
    await expect(store.tenantTransaction(TENANT_A, (r) => r.deposits.claimDue(minutes(32), 2))).resolves.toHaveLength(2);
  });

  it("claim due debits and due payouts separately", async () => {
    const store = await storeWith(TENANT_A);
    await store.tenantTransaction(TENANT_A, async (r) => {
      await r.withdrawals.insert(withdrawal(1));
      await r.withdrawals.insert(markDebited(withdrawal(2), minutes(1)));
      await r.withdrawals.insert(withdrawal(3, minutes(30)));
    });

    await store.tenantTransaction(TENANT_A, async (r) => {
      expect((await r.withdrawals.claimDebitDue(minutes(5), 10)).map((row) => row.id)).toEqual([id(1)]);
      expect((await r.withdrawals.claimPayoutDue(minutes(5), 10)).map((row) => row.id)).toEqual([id(2)]);
      await expect(r.withdrawals.findByIdempotencyKey("user-1", "w-3")).resolves.toMatchObject({ id: id(3) });
    });
  });
});
