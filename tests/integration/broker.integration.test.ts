import { AckPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, headers } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { GenericContainer, Wait } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakePaymentProvider } from "../../src/adapters/memory/fake-provider.js";
import { NatsEventConsumer } from "../../src/adapters/nats/nats-event-consumer.js";
import { NatsEventPublisher } from "../../src/adapters/nats/nats-event-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { randomIds } from "../../src/adapters/system.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import { CONSUMED_EVENTS, depositSucceededEvent } from "../../src/domain/events.js";
import { TENANT_CREATED_CONSUMER, WITHDRAWAL_REFUNDED_CONSUMER, tenantCreatedHandler, withdrawalRefundedHandler } from "../../src/usecases/consumers.js";
import { createDeposit } from "../../src/usecases/deposits.js";
import { handleProviderEvent } from "../../src/usecases/provider-events.js";
import { sendPayouts } from "../../src/usecases/jobs.js";
import type { PaymentsDeps } from "../../src/usecases/ports.js";
import { requestWithdrawal } from "../../src/usecases/withdrawals.js";
import { eventually } from "../support/eventually.js";
import { RecordingLogger, createCore, tenantCaller } from "../support/harness.js";
import { freePort } from "../support/ports.js";
import { startTraceStore } from "../support/traces.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test".

const tenant = (n: number) => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;
let database: StartedPostgreSqlContainer;
let broker: StartedTestContainer;
let pool: pg.Pool;
let store: PostgresStore;
let natsUrl: string;
let nats: NatsConnection;
const logger = new RecordingLogger();

beforeAll(async () => {
  [database, broker] = await Promise.all([
    new PostgreSqlContainer("postgres:18").withDatabase("payments").start(),
    new GenericContainer("nats:2.15.2-alpine").withCommand(["--jetstream"]).withExposedPorts(4222).withWaitStrategy(Wait.forLogMessage(/Server is ready/)).start(),
  ]);
  pool = createPool(database.getConnectionUri(), 8);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  natsUrl = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
  nats = await connect({ servers: natsUrl });
});

afterAll(async () => {
  await nats?.close();
  await pool?.end();
  await Promise.all([database?.stop(), broker?.stop()]);
});

/** What the unit tests give the use cases, but over PostgreSQL and with real ids. */
function depsOver(overrides: Partial<PaymentsDeps> = {}) {
  const { deps: core, settings, counters } = createCore();
  const deps = { ...core, settings, counters, store, ids: randomIds, logger, provider: new FakePaymentProvider() };
  return { ...deps, ...overrides } as typeof deps;
}

/** Another service's event on the broker, as CloudEvents JSON, with the header `traceparent` if one is given. */
async function publishEvent(subject: string, event: { id: string; type: string; tenantId: string; data: object }, traceparent?: string): Promise<void> {
  const body = {
    specversion: "1.0",
    id: event.id,
    type: event.type,
    source: "/chance/test",
    subject: "test",
    time: new Date().toISOString(),
    tenantid: event.tenantId,
    correlationid: "corr-broker",
    data: event.data,
  };
  const sent = headers();
  if (traceparent !== undefined) sent.set("traceparent", traceparent);
  await jetstream(nats).publish(subject, JSON.stringify(body), { headers: sent });
}

async function ensureStream(name: string, prefix: string): Promise<void> {
  const manager = await jetstreamManager(nats);
  await manager.streams.add({ name, subjects: [`${prefix}.>`] }).catch(() => manager.streams.update(name, { subjects: [`${prefix}.>`] }));
}

const withdrawalStatus = async (tenantId: string, id: string) => (await store.tenantTransaction(tenantId, (repos) => repos.withdrawals.get(id)))?.status;

describe("the consumers over NATS and PostgreSQL", () => {
  it("make a tenant's schema once for TenantCreated, however often it arrives", async () => {
    await ensureStream("TENANTS", "chance.tenants");
    const deps = depsOver();
    const consumer = new NatsEventConsumer(natsUrl, logger, [
      { stream: "TENANTS", durable: TENANT_CREATED_CONSUMER, filterSubject: `${CONSUMED_EVENTS.tenantCreated.subjectPrefix}.>`, handler: tenantCreatedHandler(deps) },
    ]);
    consumer.start();
    const created = { id: "evt-tenant-1", type: CONSUMED_EVENTS.tenantCreated.type, tenantId: tenant(1), data: { tenantId: tenant(1), name: "Acme", slug: "acme" } };

    await publishEvent(`chance.tenants.TenantCreated.${tenant(1)}`, created);
    await publishEvent(`chance.tenants.TenantCreated.${tenant(1)}`, created);
    await eventually(() => logger.lines.some((line) => line.message === "A tenant schema is ready"), 15_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await consumer.stop();

    await expect(store.repositories.tenants.exists(tenant(1))).resolves.toBe(true);
    const inbox = await pool.query("SELECT count(*)::int AS n FROM shared.inbox WHERE consumer = $1 AND event_id = $2", [TENANT_CREATED_CONSUMER, "evt-tenant-1"]);
    expect(inbox.rows[0]).toEqual({ n: 1 });
  });

  it("handle an event in the trace that its header names", async () => {
    await ensureStream("TENANTS", "chance.tenants");
    const traces = await startTraceStore();
    const tracing = await startTracing({ service: "payments", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
    const [traceId, publisher] = ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"];
    const handled: string[] = [];
    const handler = ({ id }: { id: string }) => Promise.resolve(void handled.push(id));
    const subject = `chance.tenants.Traced.${tenant(8)}`;
    const consumer = new NatsEventConsumer(natsUrl, logger, [{ stream: "TENANTS", durable: "traced", filterSubject: "chance.tenants.Traced.>", handler }]);
    consumer.start();

    const event = { type: "si.chance.tenants.Traced.v1", tenantId: tenant(8), data: {} };
    await publishEvent(subject, { ...event, id: "evt-traced" }, `00-${traceId}-${publisher}-01`);
    await publishEvent(subject, { ...event, id: "evt-untraced" });
    await eventually(() => handled.length === 2);
    await consumer.stop();
    await tracing.stop();
    await traces.close();

    expect(traces.spans()).toEqual([
      expect.objectContaining({
        name: "process si.chance.tenants.Traced.v1",
        kind: "consumer",
        traceId,
        parentSpanId: publisher,
        attributes: expect.objectContaining({ "messaging.destination.name": subject, "messaging.message.id": "evt-traced" }),
      }),
    ]);
  });

  it("go on with the events of the others while more than a thousand of one tenant cannot be handled", async () => {
    await ensureStream("STUCK", "chance.stuck");
    const send = (id: string, tenantId: string) => publishEvent(`chance.stuck.Event.${tenantId}`, { id, type: "si.chance.test.Event.v1", tenantId, data: {} });
    await Promise.all(Array.from({ length: 1100 }, (_, n) => send(`evt-stuck-${n}`, tenant(9))));
    await send("evt-other", tenant(10));
    const handled: string[] = [];
    const handler = ({ id, tenantId }: { id: string; tenantId: string }) => (tenantId === tenant(9) ? Promise.reject(new Error("the schema is gone")) : Promise.resolve(void handled.push(id)));
    const consumer = new NatsEventConsumer(natsUrl, new RecordingLogger(), [{ stream: "STUCK", durable: "stuck", filterSubject: "chance.stuck.>", handler }]);
    consumer.start();
    try {
      await eventually(() => handled.length === 1, 15_000);
    } finally {
      await consumer.stop();
    }
    expect(handled).toEqual(["evt-other"]);
  });

  it("read on when a new version wants other settings than the durable has, and bring them to the broker", async () => {
    await ensureStream("SETTINGS", "chance.settings");
    const { consumers } = await jetstreamManager(nats);
    await consumers.add("SETTINGS", { durable_name: "settings", filter_subject: "chance.settings.>", ack_policy: AckPolicy.Explicit, max_ack_pending: 1000 });
    await publishEvent("chance.settings.Event", { id: "evt-settings", type: "si.chance.test.Event.v1", tenantId: tenant(11), data: {} });
    const handled: string[] = [];
    const handler = ({ id }: { id: string }) => Promise.resolve(void handled.push(id));
    const consumer = new NatsEventConsumer(natsUrl, logger, [{ stream: "SETTINGS", durable: "settings", filterSubject: "chance.settings.>", handler }]);
    consumer.start();
    try {
      await eventually(() => handled.length === 1, 15_000);
    } finally {
      await consumer.stop();
    }
    expect((await consumers.info("SETTINGS", "settings")).config.max_ack_pending).toBe(-1);
  });

  it("stop after the event in hand and give the fetched ones back, so the next instance has them long before the minute is over", async () => {
    await ensureStream("HANDOVER", "chance.handover");
    const events = ["evt-1", "evt-2", "evt-3"];
    for (const id of events) await publishEvent("chance.handover.Event", { id, type: "si.chance.test.Event.v1", tenantId: tenant(3), data: {} });
    const handled: string[] = [];
    let finish: () => void = () => undefined;
    const instance = (work: () => Promise<void>) => {
      const handler = ({ id }: { id: string }) => (handled.push(id), work());
      const consumer = new NatsEventConsumer(natsUrl, logger, [{ stream: "HANDOVER", durable: "handover", filterSubject: "chance.handover.>", handler }]);
      consumer.start();
      return consumer;
    };

    const first = instance(() => new Promise((resolve) => (finish = resolve)));
    await eventually(() => handled.length === 1);
    // An event still on its way when the consumer stops is not given back; it comes again after the minute.
    const { consumers } = await jetstreamManager(nats);
    await vi.waitFor(async () => expect((await consumers.info("HANDOVER", "handover")).num_ack_pending).toBe(3), 15_000);
    const stopping = first.stop();
    finish();
    await stopping;
    expect(handled).toEqual(["evt-1"]);

    const second = instance(() => Promise.resolve());
    await eventually(() => handled.length === 3, 20_000);
    await second.stop();
    expect(handled.sort()).toEqual(events);
  });

  it("start while the TRADING stream is missing, keep trying, and refund a failed withdrawal once the stream and the event exist", async () => {
    const tenantId = tenant(2);
    await store.transaction((repos) => repos.tenants.provision(tenantId, new Date()));
    const deps = depsOver();
    const { withdrawal } = await requestWithdrawal(deps, tenantCaller("user-1", tenantId), { idempotencyKey: "refund-me", amount: 400 });
    deps.settings.payoutsFail = true;
    await sendPayouts(deps, 20);
    expect(await withdrawalStatus(tenantId, withdrawal.id)).toBe("failed");
    const consumer = new NatsEventConsumer(
      natsUrl,
      logger,
      [{ stream: "TRADING", durable: WITHDRAWAL_REFUNDED_CONSUMER, filterSubject: `${CONSUMED_EVENTS.withdrawalRefunded.subjectPrefix}.>`, handler: withdrawalRefundedHandler(deps) }],
      { retryMs: 50, maxRetryMs: 200 },
    );
    const before = logger.lines.length;

    consumer.start();
    await eventually(() => logger.lines.slice(before).some((line) => line.level === "warn"), 10_000);
    await ensureStream("TRADING", "chance.trading");
    await publishEvent(`chance.trading.WithdrawalRefunded.${tenantId}`, {
      id: "evt-refund-1",
      type: CONSUMED_EVENTS.withdrawalRefunded.type,
      tenantId,
      data: { withdrawalId: withdrawal.id, userId: "user-1", amount: 400 },
    });
    await waitFor(async () => (await withdrawalStatus(tenantId, withdrawal.id)) === "refunded");
    await consumer.stop();
  });
});

describe("the outbox relay over NATS", () => {
  it("publishes DepositSucceeded to PAYMENTS under the contract's subject and type, once however often it runs", async () => {
    const tenantId = tenant(3);
    await store.transaction((repos) => repos.tenants.provision(tenantId, new Date()));
    const deps = depsOver();
    const { deposit } = await createDeposit(deps, tenantCaller("user-1", tenantId), { idempotencyKey: "pay-me", amount: 2500 });
    deps.provider.pay(deposit.providerSessionId!);
    await handleProviderEvent(deps, { id: "evt_paid", type: "checkout.session.completed", objectKind: "checkout_session", objectId: deposit.providerSessionId!, correlationId: "corr-paid" });
    const publisher = new NatsEventPublisher(natsUrl, logger, { maxAgeMs: 86_400_000 });
    const relay = new OutboxRelay({ store, publisher, clock: deps.clock, logger, pollMs: 10 });

    const manager = await jetstreamManager(nats);
    const messages = async () => (await manager.streams.info("PAYMENTS")).state.messages;
    await expect(store.repositories.outbox.oldestWaiting()).resolves.toEqual(deps.clock.now());
    await relay.runOnce();
    await expect(store.repositories.outbox.oldestWaiting()).resolves.toBeNull();
    const published = await messages();
    // A relay that dies before it marks its rows publishes them again: the broker drops the repeats by message id.
    await pool.query("UPDATE shared.outbox SET published_at = NULL");
    await relay.runOnce();
    await publisher.close();

    expect(await messages()).toBe(published);
    const stored = await manager.streams.getMessage("PAYMENTS", { last_by_subj: `chance.payments.DepositSucceeded.${tenantId}` });
    expect(stored?.json()).toMatchObject({ type: "si.chance.payments.DepositSucceeded.v1", tenantid: tenantId, data: { depositId: deposit.id, amount: 2500 } });
    // The request's id, read back from the deposit's row; the webhook is only the cause.
    expect(stored?.json()).toMatchObject({ correlationid: tenantCaller().correlationId, causationid: "evt_paid" });
    // Nothing of this was traced.
    expect(stored?.header.keys()).toEqual(["Nats-Msg-Id"]);
  });

  it("sends the headers it is given beside the message id", async () => {
    const publisher = new NatsEventPublisher(natsUrl, logger, { maxAgeMs: 86_400_000 });
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const subject = `chance.payments.DepositSucceeded.${tenant(9)}`;
    const now = new Date();
    const event = depositSucceededEvent({ id: tenant(10), tenantId: tenant(9), userId: "user-1", amount: 1 }, now, { eventId: "evt-headers", now, correlationId: "corr", causationId: "req" });
    await publisher.publish(subject, event, event.id, { traceparent });
    await publisher.close();

    const stored = await (await jetstreamManager(nats)).streams.getMessage("PAYMENTS", { last_by_subj: subject });
    expect([stored?.header.get("Nats-Msg-Id"), stored?.header.get("traceparent")]).toEqual(["evt-headers", traceparent]);
    expect(stored?.json()).toEqual(event);
  });
});

describe("the PAYMENTS stream", () => {
  const event = (id: string, padding = "") => ({ specversion: "1.0", id, type: "t", source: "/chance/payments", subject: "s", time: "2026-11-01T10:00:00Z", data: { padding } }) as never;
  const broker = (port: number) =>
    new GenericContainer("nats:2.15.2-alpine").withCommand(["--jetstream"]).withExposedPorts({ container: 4222, host: port }).withWaitStrategy(Wait.forLogMessage(/Server is ready/)).start();
  let port = 0;
  let own: StartedTestContainer;

  beforeAll(async () => {
    port = await freePort();
    own = await broker(port);
  });
  afterAll(async () => {
    await own?.stop();
  });

  it("is made again on the same connection when the broker comes back without its disk", async () => {
    const publisher = new NatsEventPublisher(`nats://127.0.0.1:${port}`, logger);
    await publisher.publish("chance.payments.DepositSucceeded.t1", event("e1"), "e1");
    const { nc } = await publisher.ready();

    await own.stop();
    own = await broker(port);

    await vi.waitFor(() => publisher.publish("chance.payments.DepositSucceeded.t1", event("e2"), "e2"), { timeout: 20_000, interval: 300 });
    expect((await publisher.ready()).nc).toBe(nc);
    const { config, state } = await (await jetstreamManager(nc)).streams.info("PAYMENTS");
    expect(state.messages).toBe(1);
    expect(config).toMatchObject({ max_bytes: 192 * 1024 * 1024, discard: "new" });
    await publisher.close();
  }, 60_000);

  it("refuses new events when it is full and keeps the old ones, until a larger size makes room", async () => {
    const small = new NatsEventPublisher(`nats://127.0.0.1:${port}`, logger, { maxMib: 1 });
    const large = "x".repeat(300_000);
    await small.publish("chance.payments.DepositSucceeded.t1", event("f1", large), "f1");
    await small.publish("chance.payments.DepositSucceeded.t1", event("f2", large), "f2");
    await small.publish("chance.payments.DepositSucceeded.t1", event("f3", large), "f3");
    await expect(small.publish("chance.payments.DepositSucceeded.t1", event("f4", large), "f4")).rejects.toThrow("maximum bytes exceeded");
    const manager = await jetstreamManager((await small.ready()).nc);
    const before = (await manager.streams.info("PAYMENTS")).state;

    const larger = new NatsEventPublisher(`nats://127.0.0.1:${port}`, logger, { maxMib: 2 });
    await larger.publish("chance.payments.DepositSucceeded.t1", event("f4", large), "f4");
    const after = (await manager.streams.info("PAYMENTS")).state;
    expect(after.first_seq).toBe(before.first_seq);
    expect(after.messages).toBe(before.messages + 1);
    await Promise.all([small.close(), larger.close()]);
  });
});

describe("concurrent work over PostgreSQL", () => {
  it("makes one deposit and one session for two requests with the same Idempotency-Key", async () => {
    const tenantId = tenant(4);
    await store.transaction((repos) => repos.tenants.provision(tenantId, new Date()));
    const deps = depsOver();

    const results = await Promise.all([1, 2].map(() => createDeposit(deps, tenantCaller("user-1", tenantId), { idempotencyKey: "twice", amount: 900 })));

    expect(results.map((result) => result.created).sort()).toEqual([false, true]);
    expect(deps.provider.sessions()).toHaveLength(1);
    expect(deps.counters.counted).toEqual(["deposit started 900"]);
  });

  it("counts a deposit as paid once when several webhooks about it arrive together", async () => {
    const tenantId = tenant(7);
    await store.transaction((repos) => repos.tenants.provision(tenantId, new Date()));
    const deps = depsOver();
    const { deposit } = await createDeposit(deps, tenantCaller("user-1", tenantId), { idempotencyKey: "paid-once", amount: 900 });
    const objectId = deposit.providerSessionId ?? "";
    deps.provider.pay(objectId);

    const outcomes = await Promise.all(["evt_a", "evt_a", "evt_b"].map((id) => handleProviderEvent(deps, { id, type: "t", objectKind: "checkout_session", objectId, correlationId: "corr" })));

    expect(outcomes.filter((outcome) => outcome === "processed")).toHaveLength(1);
    expect(deps.counters.counted).toEqual(["deposit started 900", "deposit paid 900"]);
  });

  it("holds no connection while the provider is slow: with a pool of two and six deposits waiting, the readiness ping answers", async () => {
    const tenantId = tenant(5);
    await store.transaction((repos) => repos.tenants.provision(tenantId, new Date()));
    const smallPool = createPool(database.getConnectionUri(), 2);
    const smallStore = new PostgresStore(smallPool, logger);
    const provider = new FakePaymentProvider();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const create = provider.createCheckoutSession.bind(provider);
    provider.createCheckoutSession = async (input) => {
      await gate;
      return create(input);
    };
    const deps = depsOver({ store: smallStore, provider });

    const creating = Array.from({ length: 6 }, (_, n) => createDeposit(deps, tenantCaller(`user-${n}`, tenantId), { idempotencyKey: `slow-${n}`, amount: 100 }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    await smallStore.ping();
    const pingMs = Date.now() - started;
    release();
    await Promise.all(creating);
    await smallPool.end();

    expect(pingMs).toBeLessThan(500);
  });

  it("claims each due payout once with two job runners at the same time: one WithdrawalFailed per withdrawal", async () => {
    const tenantId = tenant(6);
    await store.transaction((repos) => repos.tenants.provision(tenantId, new Date()));
    const deps = depsOver();
    const ids: string[] = [];
    for (let n = 0; n < 5; n += 1) ids.push((await requestWithdrawal(deps, tenantCaller("user-1", tenantId), { idempotencyKey: `race-${n}`, amount: 10 })).withdrawal.id);
    deps.settings.payoutsFail = true;

    await Promise.all([sendPayouts(deps, 20), sendPayouts(deps, 20)]);

    const events = await pool.query<{ aggregate_id: string }>("SELECT aggregate_id FROM shared.outbox WHERE type = $1 AND aggregate_id = ANY($2)", ["si.chance.payments.WithdrawalFailed.v1", ids]);
    expect(events.rows.map((row) => row.aggregate_id).sort()).toEqual([...ids].sort());
  });
});

/** Waits until an asynchronous condition holds; fails after `ms`. */
async function waitFor(condition: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("the condition did not come true in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
