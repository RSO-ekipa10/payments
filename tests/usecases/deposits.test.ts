import { describe, expect, it } from "vitest";
import { failDeposit } from "../../src/domain/deposit.js";
import { attachSession, createDeposit, getDeposit, reconcileDelayMs } from "../../src/usecases/deposits.js";
import { IdempotencyKeyReused, NotFound, PaymentProviderRejected, PaymentProviderUnavailable, TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import { checkDeposits } from "../../src/usecases/jobs.js";
import type { TenantRepositories } from "../../src/usecases/ports.js";
import { CHECKOUT, TENANT_A, TENANT_B, tenantCaller } from "../support/harness.js";
import { setupSaga } from "../support/saga.js";

const MINUTE = 60_000;

describe("createDeposit", () => {
  it("commits a pending deposit, gets its checkout session with the configured return addresses, and answers the link", async () => {
    const saga = await setupSaga();
    const now = saga.clock.now();

    const { deposit, created } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "first-deposit", amount: 2500 });

    expect(created).toBe(true);
    const [session] = saga.provider.sessions();
    expect(deposit).toMatchObject({ tenantId: TENANT_A, userId: "user-1", amount: 2500, status: "pending", providerSessionId: session?.id, checkoutUrl: session?.url });
    expect(deposit.correlationId).toBe(tenantCaller().correlationId);
    expect(session?.metadata).toEqual({ tenantId: TENANT_A, depositId: deposit.id });
    expect(saga.deposits()).toEqual([deposit]);
    // The job looks a minute later only if the webhook has not settled it by then.
    expect(deposit.nextCheckAt).toEqual(new Date(now.getTime() + MINUTE));
  });

  it("sends the provider the return addresses of the configuration and nothing a caller chose", async () => {
    const saga = await setupSaga();
    let asked: unknown = null;
    const create = saga.provider.createCheckoutSession.bind(saga.provider);
    saga.provider.createCheckoutSession = (input) => {
      asked = input;
      return create(input);
    };

    const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 700 });

    expect(asked).toEqual({ depositId: deposit.id, tenantId: TENANT_A, amount: 700, ...CHECKOUT });
  });

  it("answers a repeat of the key and body with the same deposit, still in the first request's correlation, and asks the provider no more", async () => {
    const saga = await setupSaga();
    const first = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "again", amount: 500 });

    const repeat = await createDeposit(saga.deps, tenantCaller("user-1", TENANT_A, 2), { idempotencyKey: "again", amount: 500 });

    expect(repeat).toEqual({ deposit: first.deposit, created: false });
    expect(repeat.deposit.correlationId).toBe(tenantCaller().correlationId);
    expect(saga.provider.calls).toEqual(["createCheckoutSession"]);
  });

  it("makes one deposit and one session when the same key comes twice at the same moment", async () => {
    const saga = await setupSaga();

    const results = await Promise.all([1, 2].map(() => createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "twice", amount: 900 })));

    expect(results.map((result) => result.created).sort()).toEqual([false, true]);
    expect(saga.deposits()).toHaveLength(1);
    expect(saga.provider.sessions()).toHaveLength(1);
  });

  it("refuses the key with another body, while another user may use the same key", async () => {
    const saga = await setupSaga();
    await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "shared", amount: 500 });

    const reused = createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "shared", amount: 501 });

    await expect(reused).rejects.toBeInstanceOf(IdempotencyKeyReused);
    await expect(reused).rejects.toMatchObject({ code: "idempotency_key_reused" });
    expect((await createDeposit(saga.deps, tenantCaller("user-2"), { idempotencyKey: "shared", amount: 501 })).created).toBe(true);
  });

  it.each([0, -1, 2.5, 1_000_001, "100", true, null, undefined, Number.NaN])("refuses the amount %s before anything is stored", async (amount) => {
    const saga = await setupSaga();
    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount })).rejects.toBeInstanceOf(ValidationFailed);
    expect(saga.deposits()).toEqual([]);
  });

  it.each(["", "has space", "ü", "k".repeat(256), 7, ["a", "b"]])("refuses the Idempotency-Key %j", async (idempotencyKey) => {
    const saga = await setupSaga();
    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey, amount: 500 })).rejects.toMatchObject({
      code: "validation_failed",
      fields: [{ field: "Idempotency-Key", message: expect.stringContaining("1 to 255") }],
    });
  });

  it("says the Idempotency-Key is required when there is none", async () => {
    const saga = await setupSaga();
    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: undefined, amount: 500 })).rejects.toMatchObject({
      fields: [{ field: "Idempotency-Key", message: "is required" }],
    });
  });

  it("holds no transaction open while the provider is asked", async () => {
    const saga = await setupSaga();
    const create = saga.provider.createCheckoutSession.bind(saga.provider);
    let storeWasFree: boolean | null = null;
    saga.provider.createCheckoutSession = async (input) => {
      // A transaction open around this call would keep this one waiting.
      const waited = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 200));
      storeWasFree = await Promise.race([saga.store.transaction(() => Promise.resolve(true)), waited]);
      return create(input);
    };

    await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 });

    expect(storeWasFree).toBe(true);
  });

  it("answers 503 with Retry-After while the provider is down, keeps the deposit waiting, and finishes it on the same key", async () => {
    const saga = await setupSaga();
    saga.provider.failNext(new PaymentProviderUnavailable("connection refused"));

    const failure = createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "later", amount: 500 });

    await expect(failure).rejects.toMatchObject({ kind: "unavailable", code: "provider_unavailable", retryAfterSeconds: 10 });
    expect(saga.deposits()).toEqual([expect.objectContaining({ status: "pending", providerSessionId: null, checkoutUrl: null })]);
    expect(saga.logger.lines).toContainEqual(expect.objectContaining({ level: "warn" }));

    const finished = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "later", amount: 500 });
    expect(finished.created).toBe(false);
    expect(finished.deposit.checkoutUrl).toBe(saga.provider.sessions()[0]?.url);
  });

  it("gets the same session again when the provider made it but its answer was lost", async () => {
    const saga = await setupSaga();
    saga.provider.loseNextAnswers("createCheckoutSession");
    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "lost", amount: 500 })).rejects.toMatchObject({ code: "provider_unavailable" });

    const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "lost", amount: 500 });

    expect(saga.provider.sessions()).toHaveLength(1);
    expect(deposit.providerSessionId).toBe(saga.provider.sessions()[0]?.id);
  });

  it("takes a refusal of the provider for our own mistake: an error in the log and a longer wait", async () => {
    const saga = await setupSaga();
    saga.provider.failNext(new PaymentProviderRejected(401, "unauthorized", "The payment provider refused creating a checkout session (HTTP 401)"));

    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 })).rejects.toMatchObject({ code: "provider_unavailable", retryAfterSeconds: 60 });

    expect(saga.logger.lines).toContainEqual(expect.objectContaining({ level: "error", fields: expect.objectContaining({ status: 401, providerCode: "unauthorized" }) }));
    expect(saga.deposits()[0]?.providerSessionId).toBeNull();
  });

  it("lets any other error through as it is", async () => {
    const saga = await setupSaga();
    saga.provider.failNext(new RangeError("a bug"));
    await expect(createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 })).rejects.toBeInstanceOf(RangeError);
  });

  it("lets a user have five unpaid deposits: a sixth stores nothing and asks nobody, until one of them has ended", async () => {
    const { deps, provider, clock, ...saga } = await setupSaga();
    const deposit = (key: string, userId = "user-1", tenantId = TENANT_A) => createDeposit(deps, tenantCaller(userId, tenantId), { idempotencyKey: key, amount: 100 });
    for (let n = 1; n <= 5; n += 1) await deposit(`k${n}`);

    await expect(deposit("k6")).rejects.toMatchObject({ kind: "conflict", code: "too_many_open_deposits", message: expect.stringContaining("The user has") });
    expect(saga.deposits()).toHaveLength(5);
    // A repeat makes no new one, and nobody else is touched.
    await expect(deposit("k5")).resolves.toMatchObject({ created: false });
    await expect(deposit("k1", "user-2")).resolves.toMatchObject({ created: true });
    await expect(deposit("k1", "user-1", TENANT_B)).resolves.toMatchObject({ created: true });

    provider.pay(saga.deposits()[0]!.providerSessionId!);
    clock.advanceMs(60_000);
    await checkDeposits(deps, 1);
    await expect(deposit("k6")).resolves.toMatchObject({ created: true });
  });

  it("lets five at most pass when many come at the same moment", async () => {
    const { deps, deposits } = await setupSaga();
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, n) => createDeposit(deps, tenantCaller(), { idempotencyKey: `k${n}`, amount: 100 })));
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(5);
    expect(deposits()).toHaveLength(5);
  });

  it("limits the unpaid deposits of a whole organization too, whoever they belong to", async () => {
    const saga = await setupSaga();
    const deps = { ...saga.deps, openDeposits: { perUser: 5, perTenant: 3 } };
    const deposit = (n: number, tenantId = TENANT_A) => createDeposit(deps, tenantCaller(`user-${n}`, tenantId), { idempotencyKey: "k", amount: 100 });
    for (let n = 1; n <= 3; n += 1) await deposit(n);

    await expect(deposit(4)).rejects.toMatchObject({ code: "too_many_open_deposits", message: expect.stringContaining("The organization has") });
    await expect(deposit(4, TENANT_B)).resolves.toMatchObject({ created: true });
  });

  it("lets a user make thirty deposits in an hour, declined ones too: the provider keeps them all for so long", async () => {
    const { deps, provider, clock, deposits } = await setupSaga();
    const deposit = (key: string, userId = "user-1", tenantId = TENANT_A) => createDeposit(deps, tenantCaller(userId, tenantId), { idempotencyKey: key, amount: 100 });
    for (let n = 1; n <= 30; n += 1) {
      const { deposit: made } = await deposit(`k${n}`);
      provider.decline(made.providerSessionId!);
      clock.advanceMs(60_000);
      await checkDeposits(deps, 1);
    }
    expect(deposits().map(({ status }) => status)).toEqual(Array.from({ length: 30 }, () => "failed"));

    await expect(deposit("k31")).rejects.toMatchObject({ kind: "too_many", code: "too_many_deposits", message: expect.stringContaining("The user has"), retryAfterSeconds: 30 * 60 });
    expect(deposits()).toHaveLength(30);
    expect(provider.sessions()).toHaveLength(30);
    await expect(deposit("k30")).resolves.toMatchObject({ created: false });
    await expect(deposit("k31", "user-2")).resolves.toMatchObject({ created: true });
    await expect(deposit("k31", "user-1", TENANT_B)).resolves.toMatchObject({ created: true });

    clock.advanceMs(30 * 60_000);
    await expect(deposit("k31")).resolves.toMatchObject({ created: true });
  });

  it("limits the deposits of a whole organization in an hour too", async () => {
    const saga = await setupSaga();
    const deps = { ...saga.deps, perHour: { perUser: 30, perTenant: 3 } };
    const deposit = (n: number, tenantId = TENANT_A) => createDeposit(deps, tenantCaller(`user-${n}`, tenantId), { idempotencyKey: "k", amount: 100 });
    for (let n = 1; n <= 3; n += 1) await deposit(n);

    await expect(deposit(4)).rejects.toMatchObject({ code: "too_many_deposits", message: expect.stringContaining("The organization has"), retryAfterSeconds: 3600 });
    await expect(deposit(4, TENANT_B)).resolves.toMatchObject({ created: true });
  });

  it("answers a repeat with its deposit when the first request took the last place while the repeat waited", async () => {
    const saga = await setupSaga();
    const { store } = saga.deps;
    const first = await createDeposit({ ...saga.deps, openDeposits: { perUser: 1, perTenant: 1 } }, tenantCaller(), { idempotencyKey: "twice", amount: 100 });
    // The repeat looked for its key before the first request committed.
    const late: typeof store = Object.assign(Object.create(store) as typeof store, {
      tenantTransaction: <T>(tenantId: string, work: (repos: TenantRepositories) => Promise<T>) =>
        store.tenantTransaction(tenantId, (repos) => {
          let looks = 0;
          const find = (userId: string, key: string) => ((looks += 1) === 1 ? Promise.resolve(null) : repos.deposits.findByIdempotencyKey(userId, key));
          return work({ ...repos, deposits: { ...repos.deposits, findByIdempotencyKey: find } });
        }),
    });
    const deps = { ...saga.deps, store: late, openDeposits: { perUser: 1, perTenant: 1 } };

    await expect(createDeposit(deps, tenantCaller(), { idempotencyKey: "twice", amount: 100 })).resolves.toMatchObject({ created: false, deposit: { id: first.deposit.id } });
    await expect(createDeposit(deps, tenantCaller(), { idempotencyKey: "twice", amount: 101 })).rejects.toMatchObject({ code: "idempotency_key_reused" });
    await expect(createDeposit(deps, tenantCaller(), { idempotencyKey: "another", amount: 100 })).rejects.toMatchObject({ code: "too_many_open_deposits" });
  });

  it("answers tenant_not_ready for a tenant whose schema is not there yet", async () => {
    const saga = await setupSaga();
    const newTenant = "018f3c1e-7a00-7000-8000-0000000000cc";
    await expect(createDeposit(saga.deps, tenantCaller("user-1", newTenant), { idempotencyKey: "k", amount: 500 })).rejects.toBeInstanceOf(TenantNotReady);
    expect(saga.provider.calls).toEqual([]);
  });
});

describe("attachSession", () => {
  const session = { id: "cs_late", url: "http://localhost:8080/checkout/cs_late", status: "open" as const, amount: 500, expiresAt: null, metadata: {} };

  it("keeps the session a deposit got in the meantime, and leaves an ended deposit alone", async () => {
    const saga = await setupSaga();
    const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 });

    expect(await attachSession(saga.deps, { ...deposit, providerSessionId: null }, session)).toEqual(deposit);

    const ended = failDeposit({ ...deposit, providerSessionId: null, checkoutUrl: null }, "expired", saga.clock.now());
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.deposits.save(ended));
    expect(await attachSession(saga.deps, deposit, session)).toEqual(ended);
  });

  it("waits longer for the job's next look the more looks a deposit has had", async () => {
    const saga = await setupSaga();
    saga.provider.failNext(new PaymentProviderUnavailable("down"));
    await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 }).catch(() => undefined);
    const [waiting] = saga.deposits();
    await saga.store.tenantTransaction(TENANT_A, (repos) => repos.deposits.save({ ...waiting!, checkAttempts: 3 }));

    const attached = await attachSession(saga.deps, waiting!, session);

    expect(attached.nextCheckAt).toEqual(new Date(saga.clock.now().getTime() + reconcileDelayMs(3)));
    expect([0, 1, 2, 3, 4, 50].map(reconcileDelayMs)).toEqual([1, 2, 5, 10, 20, 20].map((minutes) => minutes * MINUTE));
  });
});

describe("getDeposit", () => {
  it("shows a user their own deposit as it is now", async () => {
    const saga = await setupSaga();
    const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 });
    expect(await getDeposit(saga.deps, tenantCaller(), deposit.id.toUpperCase())).toEqual(deposit);
  });

  it("does not find another user's or another tenant's deposit, an unknown id or an id that is none", async () => {
    const saga = await setupSaga();
    const { deposit } = await createDeposit(saga.deps, tenantCaller(), { idempotencyKey: "k", amount: 500 });

    for (const [who, id] of [
      [tenantCaller("user-2"), deposit.id],
      [tenantCaller("user-1", TENANT_B), deposit.id],
      [tenantCaller(), "018f3c1e-7a00-7000-8000-000000000404"],
      [tenantCaller(), "not-an-id"],
    ] as const) {
      await expect(getDeposit(saga.deps, who, id)).rejects.toBeInstanceOf(NotFound);
    }
  });
});
