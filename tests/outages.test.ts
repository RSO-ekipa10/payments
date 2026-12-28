import { rm } from "node:fs/promises";
import { Writable } from "node:stream";
import { status } from "@grpc/grpc-js";
import type pg from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as MigrateModule from "../src/adapters/postgres/migrate.js";
import type * as RecheckModule from "../src/adapters/postgres/schema-recheck.js";
import { webhookSignature } from "../src/domain/webhook-signature.js";
import type * as LoggerModule from "../src/logger.js";
import { FakeNats } from "./support/fake-nats.js";
import { FakePostgres } from "./support/fake-postgres.js";
import { OFF, flagsFile, offFor } from "./support/flags.js";
import { GrpcTrading } from "./support/grpc-trading.js";
import { TENANT_A } from "./support/harness.js";
import { mountedDirectory } from "./support/mounted-directory.js";
import { freePort } from "./support/ports.js";
import { StubServer } from "./support/stub-server.js";
import type { Received, Reply } from "./support/stub-server.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./support/tokens.js";
import { startTraceStore } from "./support/traces.js";
import { Wire } from "./support/wire.js";

// src/main.ts as it runs, with neighbours that fail. What the modules do is tested next to them; here it is that the
// service really uses them, with the settings it was given, and that no money gets stuck between two of them. No Docker:
// the neighbours are small servers on local ports, and the migrations, which need a real database, are left out.

const seen = vi.hoisted(() => ({ migrationPools: [] as pg.Pool[], failingMigrations: 0, rechecks: [] as { at: string; look: (signal: AbortSignal) => Promise<unknown> }[], logs: [] as Record<string, unknown>[] }));

vi.mock("../src/adapters/postgres/migrate.js", async (original) => ({
  ...(await original<typeof MigrateModule>()),
  runMigrations: (pool: pg.Pool) => {
    seen.migrationPools.push(pool);
    return seen.migrationPools.length <= seen.failingMigrations ? Promise.reject(new Error("the database system is starting up")) : Promise.resolve();
  },
}));

// Its first look is due after half a minute, so the tests look themselves.
vi.mock("../src/adapters/postgres/schema-recheck.js", async (original) => {
  const { SchemaRecheck, ...rest } = await original<typeof RecheckModule>();
  class Recorded extends SchemaRecheck {
    private readonly it: { at: string; look: (signal: AbortSignal) => Promise<unknown> };
    constructor(...[migrate, logger]: ConstructorParameters<typeof SchemaRecheck>) {
      super(migrate, logger);
      this.it = { at: "made", look: migrate };
      seen.rechecks.push(this.it);
    }
    override start(): void {
      this.it.at = "started";
      super.start();
    }
    override cancel(): void {
      this.it.at = "cancelled";
      super.cancel();
    }
    override async stop(): Promise<void> {
      await super.stop();
      this.it.at = "stopped";
    }
  }
  return { ...rest, SchemaRecheck: Recorded };
});

vi.mock("../src/logger.js", async (original) => {
  const { createLogger } = await original<typeof LoggerModule>();
  const keep = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      seen.logs.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>);
      done();
    },
  });
  return { createLogger: (level: string, version: string) => createLogger(level, version, keep) };
});

// A busy machine, not the service, decides how long these take; only a test that hangs gets this far.
const PATIENT = { timeout: 20_000, interval: 10 };
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DAY_MS = 86_400_000;
const WEBHOOK_SECRET = "only-in-tests";
const FAST_RETRIES = { OUTGOING_RETRY_INITIAL_MS: "1", OUTGOING_RETRY_MAX_MS: "2" };
const NEIGHBOURS = [
  "DATABASE_URL",
  "NATS_URL",
  "PROVIDER_BASE_URL",
  "PROVIDER_API_KEY",
  "WEBHOOK_SECRET",
  "TRADING_DEBIT_TRANSPORT",
  "TRADING_GRPC_URL",
  "TRADING_BASE_URL",
  "KEYCLOAK_TOKEN_URL",
  "KEYCLOAK_CLIENT_SECRET",
  "RUNTIME_CONFIG_DIR",
  "FORCE_PAYOUT_FAILURE",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "EXCHANGE_RATE_API_URL",
  "EXCHANGE_RATE_API_KEY",
];

/** The body of an answer, a problem too: its `status` says enough. */
type Answer = Record<string, unknown> & { id: string };

const cleanups: (() => Promise<unknown>)[] = [];
const exits: unknown[] = [];
const logged = (message: string) => seen.logs.filter(({ msg }) => msg === message);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stops the clock the service reads, so that only `later` makes something due; its timers go on, and each look of vi.waitFor counts 10 ms. */
const stopTheClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** "silent" takes requests and never answers. */
type State = "up" | "down" | "silent";

/** An HTTP neighbour that answers with `up` while it is up. */
async function neighbour(up: (request: Received) => Reply) {
  const server = new StubServer();
  const it = { state: "up" as State, url: "", received: server.received, keys: () => server.received.flatMap(({ headers }) => headers["idempotency-key"] ?? []), stop: () => server.stop() };
  server.answer((request) => (it.state === "silent" ? null : it.state === "down" ? { status: 503 } : up(request)));
  await server.start();
  it.url = server.url;
  cleanups.push(it.stop);
  return it;
}

/** The caller hung up before the 3 s an attempt has by default. */
const gaveUpEarly = ({ gaveUpAfterMs }: Received) => gaveUpAfterMs !== null && gaveUpAfterMs < 2900;

/** The payment provider: one object per Idempotency-Key, whose status a test sets with `settle`. */
async function paymentProvider() {
  const made = new Map<string, Record<string, unknown>>();
  const provider = await neighbour(({ method, path, headers, body }) => {
    if (method === "GET") {
      const object = [...made.values()].find(({ id }) => path.endsWith(`/${String(id)}`));
      return object === undefined ? { status: 404 } : { status: 200, json: object };
    }
    const key = String(headers["idempotency-key"]);
    const payout = path === "/v1/payouts";
    const id = `${payout ? "po" : "cs"}_${key}`;
    const { amount, destination, metadata } = JSON.parse(body) as Record<string, unknown>;
    if (!made.has(id)) made.set(id, { id, url: `http://pay.example/${id}`, status: payout ? "pending" : "open", amount, destination, metadata });
    return { status: 201, json: made.get(id) };
  });
  const settle = (id: string, status: string) => {
    made.get(id)!["status"] = status;
  };
  return Object.assign(provider, { settle, settings: { PROVIDER_BASE_URL: provider.url, PROVIDER_API_KEY: "only-in-tests", WEBHOOK_SECRET } });
}

interface TradingNeighbour {
  /** The withdrawal of every debit it was asked for. */
  asked: () => string[];
  silence: (on: boolean) => void;
  /** Every caller so far hung up before the 3 s an attempt has by default. */
  leftEarly: () => boolean;
  settings: Record<string, string>;
}

const TRADING: Record<"gRPC" | "REST", () => Promise<TradingNeighbour>> = {
  gRPC: async () => {
    const debits = await grpcTrading();
    return {
      asked: () => debits.received.map(({ message }) => message.withdrawal_id),
      silence: (on) => (debits.silent = on),
      leftEarly: () => debits.received.every(({ cancelled, deadlineInMs }) => cancelled && deadlineInMs < 2900),
      settings: { TRADING_GRPC_URL: `127.0.0.1:${debits.port}` },
    };
  },
  REST: async () => {
    const debits = await neighbour(() => ({ status: 200, json: { status: "debited" } }));
    return {
      asked: debits.keys,
      silence: (on) => (debits.state = on ? "silent" : "up"),
      leftEarly: () => debits.received.every(gaveUpEarly),
      settings: { TRADING_DEBIT_TRANSPORT: "rest", TRADING_BASE_URL: debits.url },
    };
  },
};

async function grpcTrading(): Promise<GrpcTrading> {
  const debits = new GrpcTrading();
  await debits.start();
  cleanups.push(() => Promise.resolve(debits.stop()));
  return debits;
}

/** Keycloak's token endpoint; the service needs it as soon as it has an address of trading. */
async function tokenEndpoint() {
  const tokens = await neighbour(() => ({ status: 200, json: { access_token: "service-token", expires_in: 300 } }));
  return Object.assign(tokens, { settings: { KEYCLOAK_TOKEN_URL: `${tokens.url}/token`, KEYCLOAK_CLIENT_SECRET: "only-in-tests" } });
}

async function database() {
  const postgres = new FakePostgres();
  const url = await postgres.start();
  cleanups.push(() => postgres.stop());
  return Object.assign(postgres, { settings: { DATABASE_URL: url } });
}

/** A broker with the streams payments reads; `found` waits until the publisher and both consumers are at work there. */
async function runningBroker() {
  const broker = new FakeNats();
  for (const stream of ["TENANTS", "TRADING"]) broker.addStream(stream);
  const url = await broker.up();
  cleanups.push(() => broker.down());
  const found = () => vi.waitFor(() => expect([...logged("Consuming events"), ...logged("Connected to NATS, the stream is in place")]).toHaveLength(3), PATIENT);
  return Object.assign(broker, { settings: { NATS_URL: url }, found });
}

/** The directory the chart mounts, with a flags file in it. */
async function mountedFlags(text: string) {
  const mounted = await mountedDirectory();
  cleanups.push(() => rm(mounted.dir, { recursive: true, force: true }));
  await mounted.swap({ "flags.json": text });
  return mounted;
}

describe("the running service while its neighbours fail", () => {
  let keys: Awaited<ReturnType<typeof createTestKeys>>;
  let keyServer: Awaited<ReturnType<typeof neighbour>>;

  beforeAll(async () => {
    keys = await createTestKeys();
  });
  beforeEach(async () => {
    exits.length = 0;
    Object.assign(seen, { migrationPools: [], failingMigrations: 0, rechecks: [], logs: [] });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exits.push(code);
      return undefined as never;
    });
    const jwks = await keys.jwks();
    keyServer = await neighbour(() => ({ status: 200, json: jwks }));
  });
  afterEach(async () => {
    // The service first: it still talks to the neighbours.
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Imports main.ts, which starts the service. `stop` sends SIGTERM and waits for the exit; it runs after the test if the test did not. */
  async function start(settings: Record<string, string>) {
    const [port, metricsPort] = [String(await freePort()), String(await freePort())];
    for (const name of NEIGHBOURS) vi.stubEnv(name, "");
    const common = { APP_ENV: "local", LOG_LEVEL: "info", MAX_EVENT_LOOP_DELAY_MS: "10000", OUTBOX_POLL_MS: "50", JOB_POLL_MS: "50" };
    const auth = { AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, AUTH_JWKS_URL: `${keyServer.url}/certs` };
    const tenants = settings["DATABASE_URL"] === undefined ? { LOCAL_TENANT_IDS: TENANT_A } : {};
    const env = { ...common, ...auth, ...tenants, PORT: port, METRICS_PORT: metricsPort, ...settings };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

    const signals = ["SIGTERM", "SIGINT"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const stop = async () => {
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(exits).toEqual([0]), PATIENT);
      signals.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) if (!before[index]?.includes(listener)) process.off(signal, listener);
      });
    };

    vi.resetModules();
    await import("../src/main.js");
    const base = `http://127.0.0.1:${port}`;
    await vi.waitFor(async () => expect((await fetch(`${base}/health/startup`)).status).toBe(200), PATIENT);
    cleanups.push(stop);

    const token = await keys.sign({ roles: ["trader"], organization: [TENANT_A], expiresIn: 30 * 86_400 });
    const send = async (path: string, init: RequestInit): Promise<Answer> => {
      const response = await fetch(`${base}${path}`, init);
      const body = (await response.json()) as Answer;
      return { ...body, retryAfter: response.headers.get("retry-after") };
    };
    const get = (path: string) => send(path, { headers: { authorization: `Bearer ${token}` } });
    const post = (path: string, idempotencyKey: string) =>
      send(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": idempotencyKey }, body: JSON.stringify({ amount: 500 }) });
    const webhook = (type: string, object: string, id: string) => {
      const body = JSON.stringify({ id: `evt_${id}`, type, data: { object, id } });
      const t = String(Math.floor(Date.now() / 1000));
      const signature = `t=${t},v1=${webhookSignature(WEBHOOK_SECRET, t, Buffer.from(body)).toString("hex")}`;
      return send("/v1/webhooks/payment-provider", { method: "POST", headers: { "content-type": "application/json", "provider-signature": signature }, body });
    };
    /** The value of a series, by its name and labels as a scrape shows them. */
    const metric = async (series: string) => {
      const lines = (await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text()).split("\n");
      return Number(lines.find((line) => line.startsWith(`${series} `))?.slice(series.length));
    };
    return { get, stop, webhook, metric, deposit: (key: string) => post("/v1/deposits", key), withdraw: (key: string) => post("/v1/withdrawals", key) };
  }

  /** A deposit nobody has made; the answer shows how far a request got. */
  const SOME_DEPOSIT = "/v1/deposits/018f3c1e-7a00-7000-8000-000000000001";

  it("goes on verifying tokens when the signing keys are due and the identity provider is down", async () => {
    stopTheClock();
    const { get } = await start({});
    expect(await get(SOME_DEPOSIT)).toMatchObject({ status: 404, code: "deposit_not_found" });

    await keyServer.stop();
    later(11 * 60_000);

    expect(await get(SOME_DEPOSIT)).toMatchObject({ status: 404, code: "deposit_not_found" });
    await vi.waitFor(() => expect(logged("The signing keys cannot be fetched again; the last ones stand in")).toHaveLength(1), PATIENT);
  });

  it("answers 503 while the database hangs or is gone, refuses what is over the limit at once, never a probe, and recovers", async () => {
    const postgres = await database();
    const { get, metric } = await start({ ...postgres.settings, DATABASE_STATEMENT_TIMEOUT_MS: "2000", MAX_REQUESTS_IN_FLIGHT: "2", MAX_REQUESTS_IN_FLIGHT_PER_TENANT: "2" });
    // It answers that it has no such tenant.
    expect(await get(SOME_DEPOSIT)).toMatchObject({ code: "tenant_not_ready" });
    expect(postgres.parameters.at(-1)).toMatchObject({ statement_timeout: "2000", idle_in_transaction_session_timeout: "10000" });

    // Two get a place and wait for the database. The third, whichever that is, hears at once that it is one too many.
    postgres.silent = true;
    let waiting = 3;
    const answers = Array.from({ length: 3 }, () => get(SOME_DEPOSIT).finally(() => (waiting -= 1)));
    expect(await Promise.race(answers)).toMatchObject({ status: 503, code: "overloaded", retryAfter: "2" });
    expect(await get("/health/live")).toMatchObject({ status: "up" });
    expect(waiting).toBe(2);
    // A scrape does not wait for the database, and only what comes from there is missing.
    expect(await metric("outbox_oldest_event_age_seconds")).toBeNaN();
    expect(await metric('db_pool_connections{state="total"}')).toBeGreaterThan(0);
    const late = (await Promise.all(answers)).filter(({ code }) => code !== "overloaded");
    expect(late).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({ status: 503, code: "database_unavailable", retryAfter: "5" }) as unknown));

    postgres.silent = false;
    await vi.waitFor(async () => expect(await get(SOME_DEPOSIT)).toMatchObject({ code: "tenant_not_ready" }), PATIENT);

    await postgres.stop();
    expect(await get(SOME_DEPOSIT)).toMatchObject({ status: 503, code: "database_unavailable" });
    expect(await get("/health/ready")).toMatchObject({ status: 503, code: "not_ready" });
    expect(await get("/health/live")).toMatchObject({ status: "up" });
    expect(exits).toEqual([]);
  });

  it("outlives the loss of its idle database connections", async () => {
    const postgres = await database();
    const { get } = await start({ ...postgres.settings, OUTBOX_POLL_MS: "60000", JOB_POLL_MS: "60000" });
    await vi.waitFor(() => expect(postgres.statements.some(({ text }) => text.includes("shared.provider_events"))).toBe(true), PATIENT);
    expect(await get("/health/ready")).toMatchObject({ status: "up" });

    postgres.dropConnections();

    await vi.waitFor(() => expect(logged("An idle database connection failed").length).toBeGreaterThan(0), PATIENT);
    // The pool may still hold another one that is as dead: that costs a probe, not the process.
    await vi.waitFor(async () => expect(await get("/health/ready")).toMatchObject({ status: "up" }), PATIENT);
    expect(exits).toEqual([]);
  });

  it("waits for a database that is still starting, and migrates it over a connection without limits", async () => {
    const postgres = await database();
    seen.failingMigrations = 1;
    await start(postgres.settings);

    expect(seen.migrationPools).toHaveLength(2);
    const [pool] = seen.migrationPools;
    expect(pool?.options).not.toHaveProperty("statement_timeout");
    expect(pool?.options).not.toHaveProperty("query_timeout");
    expect(pool?.ended).toBe(true);
  });

  it("looks through the schemas again after its start, on a connection with limits, until it is told to stop", async () => {
    const postgres = await database();
    const { stop } = await start({ ...postgres.settings, SHUTDOWN_DELAY_MS: "300" });
    const [recheck] = seen.rechecks;
    expect(recheck?.at).toBe("started");

    await recheck?.look(new AbortController().signal);
    expect(seen.migrationPools).toHaveLength(2);
    expect(seen.migrationPools[1]?.options).toMatchObject({ statement_timeout: 5000, query_timeout: 6000 });

    const stopped = stop();
    expect(recheck?.at).toBe("cancelled");
    await stopped;
    cleanups.pop();
    expect(recheck?.at).toBe("stopped");
  });

  it("purges what is older than STREAM_MAX_AGE_DAYS, and the ids of handled events a day later", async () => {
    stopTheClock();
    const now = Date.now();
    const postgres = await database();
    await start({ ...postgres.settings, STREAM_MAX_AGE_DAYS: "60" });

    const ageOf = (table: string) => {
      const [purge] = postgres.statements.filter(({ text }) => text.startsWith(`DELETE FROM ${table} `));
      return purge && Math.round((now - new Date(purge.values[0] ?? "").getTime()) / DAY_MS);
    };
    await vi.waitFor(() => expect(["shared.outbox", "shared.inbox", "shared.provider_events"].map(ageOf)).toEqual([60, 61, 61]), PATIENT);
  });

  it("takes deposits and withdrawals while the exchange rates' service is silent, and ends in time in the middle of a call", async () => {
    const rates = await neighbour(() => ({ status: 200 }));
    rates.state = "silent";
    const { get, deposit, withdraw, stop } = await start({ EXCHANGE_RATE_API_URL: rates.url, EXCHANGE_RATE_API_KEY: "only-in-tests", EXCHANGE_RATE_TIMEOUT_MS: "60000" });

    await vi.waitFor(() => expect(rates.received).toHaveLength(1), PATIENT);
    expect(await deposit("first")).toMatchObject({ status: "pending", checkoutUrl: expect.any(String) });
    expect(await withdraw("first")).toMatchObject({ amount: 500 });
    expect(await get("/v1/exchange-rates")).toMatchObject({ status: 404, code: "exchange_rates_unknown" });
    expect(await get("/health/ready")).toMatchObject({ status: "up" });
    await stop();
    cleanups.pop();
  });

  it("shows the exchange rates once their service has answered, and goes on with them after it is gone", async () => {
    const day = Math.floor(Date.now() / 1000);
    const rates = await neighbour(() => ({
      status: 200,
      json: { result: "success", time_last_update_unix: day, time_next_update_unix: day + 86_400, base_code: "EUR", conversion_rates: { USD: 1.17, GBP: 0.87, CHF: 0.93 } },
    }));
    const { get } = await start({ EXCHANGE_RATE_API_URL: rates.url, EXCHANGE_RATE_API_KEY: "only-in-tests" });

    await vi.waitFor(async () => expect(await get("/v1/exchange-rates")).toMatchObject({ base: "EUR", rates: { USD: 1.17, GBP: 0.87, CHF: 0.93 } }), PATIENT);
    await rates.stop();
    expect(await get("/v1/exchange-rates")).toMatchObject({ base: "EUR" });
    expect(rates.received).toHaveLength(1);
  });

  it("limits its calls to the provider as the settings say, and every deposit ends once the provider is back", async () => {
    stopTheClock();
    const provider = await paymentProvider();
    provider.state = "silent";
    const { get, deposit, webhook } = await start({ ...provider.settings, ...FAST_RETRIES, PROVIDER_TIMEOUT_MS: "1500", OUTGOING_ATTEMPTS: "2", OUTGOING_CONCURRENCY: "1" });

    let answered = false;
    const first = deposit("first").finally(() => (answered = true));
    await vi.waitFor(() => expect(provider.received).toHaveLength(1), PATIENT);
    expect(await deposit("second")).toMatchObject({ status: 503, code: "provider_unavailable", retryAfter: "10" });
    expect(answered).toBe(false);
    expect(await first).toMatchObject({ status: 503, code: "provider_unavailable", retryAfter: "10" });
    // Two attempts for the first one, with one key; nothing was sent for the second.
    expect(provider.received).toHaveLength(2);
    expect(new Set(provider.keys()).size).toBe(1);
    await vi.waitFor(() => expect(provider.received.every(gaveUpEarly)).toBe(true), PATIENT);

    provider.state = "up";
    const { id, ...finished } = await deposit("first");
    expect(finished).toMatchObject({ status: "pending", checkoutUrl: `http://pay.example/cs_${id}` });
    expect(new Set(provider.keys())).toEqual(new Set([id]));

    // Nobody asks for the second one again: the job finds it.
    later(61_000);
    await vi.waitFor(() => expect(new Set(provider.keys()).size).toBe(2), PATIENT);
    await vi.waitFor(async () => expect(await deposit("second")).toMatchObject({ status: "pending", checkoutUrl: expect.any(String) }), PATIENT);

    provider.settle(`cs_${id}`, "completed");
    await vi.waitFor(async () => {
      // Refused while the job has the only place; the provider sends it again too.
      await webhook("checkout.session.completed", "checkout_session", `cs_${id}`);
      expect(await get(`/v1/deposits/${id}`)).toMatchObject({ status: "succeeded" });
    }, PATIENT);
    await vi.waitFor(() => expect(logged("Published an event in memory")).toEqual([expect.objectContaining({ type: "si.chance.payments.DepositSucceeded.v1" })]), PATIENT);
  });

  it.each(["gRPC", "REST"] as const)("limits its calls to trading over %s as the settings say: what was sent is debited once, what was not is rejected", async (transport) => {
    stopTheClock();
    const [provider, debits, tokens] = [await paymentProvider(), await TRADING[transport](), await tokenEndpoint()];
    debits.silence(true);
    const { get, withdraw } = await start({
      ...provider.settings,
      ...debits.settings,
      ...tokens.settings,
      ...FAST_RETRIES,
      TRADING_TIMEOUT_MS: "1500",
      OUTGOING_ATTEMPTS: "2",
      OUTGOING_CONCURRENCY: "1",
    });

    let answered = false;
    const first = withdraw("first").finally(() => (answered = true));
    await vi.waitFor(() => expect(debits.asked()).toHaveLength(1), PATIENT);
    const refused = await withdraw("second");
    expect(refused).toMatchObject({ status: 503, code: "trading_unavailable", withdrawalId: expect.any(String) });
    expect(answered).toBe(false);
    const { id, status } = await first;
    expect(status).toBe("requested");
    expect(debits.asked()).toEqual([id, id]);
    await vi.waitFor(() => expect(debits.leftEarly()).toBe(true), PATIENT);
    expect(await get(`/v1/withdrawals/${String(refused["withdrawalId"])}`)).toMatchObject({ status: "rejected", reason: "trading_unavailable" });

    // Trading may have made the debit: only the job may ask again, with the same key, and then sends the payout.
    debits.silence(false);
    later(2000);
    await vi.waitFor(() => expect(provider.keys()).toEqual([id]), PATIENT);
    provider.settle(`po_${id}`, "paid");
    await vi.waitFor(async () => {
      later(10_000);
      expect(await get(`/v1/withdrawals/${id}`)).toMatchObject({ status: "paid_out" });
    }, PATIENT);
    expect(debits.asked()).toEqual([id, id, id]);
    expect(provider.keys()).toEqual([id]);
  });

  it("gives Keycloak's token endpoint a timeout and a circuit of its own", async () => {
    stopTheClock();
    const [debits, tokens] = [await TRADING.gRPC(), await tokenEndpoint()];
    tokens.state = "silent";
    const { withdraw } = await start({ ...debits.settings, ...tokens.settings, ...FAST_RETRIES,KEYCLOAK_TIMEOUT_MS: "1000", OUTGOING_ATTEMPTS: "10", OUTGOING_CIRCUIT_OPEN_MS: "1000" });

    // Five failures open the circuit, which ends the attempts; trading never heard of the withdrawal.
    expect(await withdraw("first")).toMatchObject({ status: 503, code: "trading_unavailable" });
    expect(tokens.received).toHaveLength(5);
    expect(debits.asked()).toEqual([]);

    tokens.state = "up";
    expect(await withdraw("second")).toMatchObject({ status: 503, code: "trading_unavailable" });
    later(1000);
    expect(await withdraw("third")).toMatchObject({ status: "debited" });
    await vi.waitFor(() => expect(tokens.received.slice(0, 5).every(gaveUpEarly)).toBe(true), PATIENT);
  });

  it("starts and serves without its broker, and finds it when it comes", async () => {
    const [provider, port] = [await paymentProvider(), await freePort()];
    const { deposit, webhook, metric } = await start({ ...provider.settings, NATS_URL: `nats://127.0.0.1:${port}` });
    const { id } = await deposit("paid");
    provider.settle(`cs_${id}`, "completed");
    expect(await webhook("checkout.session.completed", "checkout_session", `cs_${id}`)).toMatchObject({ status: "processed" });
    // The event waits in the outbox.
    await vi.waitFor(() => expect(logged("Could not publish an event").length).toBeGreaterThan(1), PATIENT);
    expect(await metric("outbox_oldest_event_age_seconds")).toBeGreaterThan(0);

    const broker = new FakeNats();
    await broker.up(port);
    cleanups.splice(-1, 0, () => broker.down());

    await vi.waitFor(() => expect(broker.subjectsIn("PAYMENTS")).toEqual([`chance.payments.DepositSucceeded.${TENANT_A}`]), PATIENT);
    await vi.waitFor(async () => expect(await metric("outbox_oldest_event_age_seconds")).toBe(0), PATIENT);
    await vi.waitFor(() => expect(new Set(broker.names)).toEqual(new Set(["payments", "payments-consumers"])), PATIENT);
  });

  it("stops in time, and not by force, while its broker hangs", async () => {
    const broker = await runningBroker();
    const { stop } = await start(broker.settings);
    await broker.found();

    broker.silent = true;
    await stop();
    cleanups.pop();
  });

  it("answers that it shuts down for SHUTDOWN_DELAY_MS, still serves, and lets a job finish what it began", async () => {
    stopTheClock();
    const provider = await paymentProvider();
    provider.state = "down";
    const { get, stop, deposit } = await start({ ...provider.settings, OUTGOING_ATTEMPTS: "1", PROVIDER_TIMEOUT_MS: "9000", SHUTDOWN_DELAY_MS: "2000" });
    expect(await deposit("waiting")).toMatchObject({ status: 503 });
    provider.state = "silent";
    later(61_000);
    await vi.waitFor(() => expect(provider.received).toHaveLength(2), PATIENT);

    const stopped = stop();
    cleanups.pop();
    expect(await get("/health/ready")).toMatchObject({ status: 503, code: "shutting_down" });
    expect(await get(SOME_DEPOSIT)).toMatchObject({ status: 404 });
    await vi.waitFor(() => expect(get("/health/live")).rejects.toThrow(), PATIENT);
    // The job still waits for the provider's answer.
    await pause(200);
    expect(exits).toEqual([]);

    await provider.stop();
    await stopped;
    expect(logged("The payment provider failed a deposit check; it is tried again later")).toHaveLength(1);
  });

  it("takes no more events once it stops, however long a job still waits: they are another instance's by then", async () => {
    stopTheClock();
    const [provider, broker] = [await paymentProvider(), await runningBroker()];
    provider.state = "down";
    const { stop, deposit } = await start({ ...provider.settings, ...broker.settings, OUTGOING_ATTEMPTS: "1", PROVIDER_TIMEOUT_MS: "9000" });
    await broker.found();
    expect(await deposit("waiting")).toMatchObject({ status: 503 });
    provider.state = "silent";
    later(61_000);
    await vi.waitFor(() => expect(provider.received).toHaveLength(2), PATIENT);

    const stopped = stop();
    cleanups.pop();
    await vi.waitFor(() => expect(broker.names.length - broker.open).toBeGreaterThan(0), PATIENT);
    broker.publish("TRADING", `chance.trading.WithdrawalRefunded.${TENANT_A}`, {});
    await pause(300);
    expect(exits).toEqual([]);
    expect(broker.verdicts).toEqual([]);

    await provider.stop();
    await stopped;
  });

  it("keeps the gRPC connection to trading until the job has the answer to its debit, and closes it then", async () => {
    stopTheClock();
    const [debits, tokens] = [await grpcTrading(), await tokenEndpoint()];
    const wire = new Wire(() => debits.port);
    await wire.start();
    cleanups.push(() => wire.stop());
    debits.answers = Array.from({ length: 3 }, () => ({ code: status.UNAVAILABLE }));
    const { stop, withdraw } = await start({ ...tokens.settings, ...FAST_RETRIES, TRADING_GRPC_URL: `127.0.0.1:${wire.port}`, TRADING_TIMEOUT_MS: "9000", OUTGOING_ATTEMPTS: "2" });
    expect(await withdraw("repeated")).toMatchObject({ status: "requested" });

    let answer = (): void => undefined;
    debits.beforeAnswer = () => new Promise((resolve) => (answer = resolve));
    later(60_000);
    await vi.waitFor(() => expect(debits.received).toHaveLength(3), PATIENT);
    const stopped = stop();
    cleanups.pop();
    await pause(200);
    expect(exits).toEqual([]);
    expect(wire.open).toBe(1);

    // The job's first attempt fails, and it still gets its second.
    debits.beforeAnswer = () => undefined;
    answer();
    await stopped;
    expect(logged("A debit was repeated")).toEqual([expect.objectContaining({ outcome: "debited" })]);
    await vi.waitFor(() => expect(wire.open).toBe(0), PATIENT);
  });

  it.each([
    ["MAX_OPEN_DEPOSITS_PER_USER", 409, "too_many_open_deposits"],
    ["MAX_PER_HOUR_PER_USER", 429, "too_many_deposits"],
  ])("keeps to %s as it was set", async (name, status, code) => {
    const provider = await paymentProvider();
    const { deposit } = await start({ ...provider.settings, [name]: "1" });
    expect(await deposit("first")).toMatchObject({ status: "pending" });
    expect(await deposit("second")).toMatchObject({ status, code });
  });

  it("pauses new deposits when the mounted file switches them off, without a restart, and ends the ones that had begun", async () => {
    const [provider, mounted] = [await paymentProvider(), await mountedFlags(flagsFile())];
    const { deposit, withdraw, webhook, metric } = await start({ ...provider.settings, RUNTIME_CONFIG_DIR: mounted.dir });
    const begun = await deposit("before");

    await mounted.swap({ "flags.json": flagsFile(offFor(TENANT_A)) });
    await vi.waitFor(() => expect(logged("A feature flag changed")).toEqual([expect.objectContaining({ flag: "deposits" })]), PATIENT);
    expect(await deposit("while-off")).toMatchObject({ status: 503, code: "deposits_paused", retryAfter: "300" });
    expect(await deposit("before")).toMatchObject({ id: begun.id });
    expect(await withdraw("while-off")).toMatchObject({ status: "debited" });
    provider.settle(`cs_${begun.id}`, "completed");
    expect(await webhook("checkout.session.completed", "checkout_session", `cs_${begun.id}`)).toMatchObject({ status: "processed" });
    expect(await metric('flag_refusals_total{flag="deposits"}')).toBe(1);
    expect(await metric('deposits_total{outcome="started"}')).toBe(1);
    expect(await metric('deposits_total{outcome="paid"}')).toBe(1);
    expect(await metric('credits_moved_total{direction="in"}')).toBe(500);

    await mounted.swap({ "flags.json": flagsFile() });
    await vi.waitFor(async () => expect(await deposit("while-off")).toMatchObject({ status: "pending" }), PATIENT);
  });

  it("goes on, and ends in time, while the store for its traces hangs", async () => {
    const [provider, store] = [await paymentProvider(), await neighbour(() => ({ status: 200 }))];
    store.state = "silent";
    const { deposit, withdraw, stop } = await start({ ...provider.settings, OTEL_EXPORTER_OTLP_ENDPOINT: store.url });

    expect(await deposit("while-it-hangs")).toMatchObject({ status: "pending", checkoutUrl: expect.any(String) });
    await vi.waitFor(() => expect(store.received.map(({ path }) => path)).toEqual(["/v1/traces"]), PATIENT);
    expect(await withdraw("while-it-hangs")).toMatchObject({ status: "debited" });
    await vi.waitFor(() => expect(provider.keys()).toHaveLength(2), PATIENT);
    await stop();
    cleanups.pop();
    // This process goes on, and with it the batch that was given up; its line in the log would come in the next test.
    await store.stop();
    await vi.waitFor(() => expect(logged("The traces cannot be sent; until they can, they are dropped")).toHaveLength(1), PATIENT);
  });

  it("sends the traces of its requests to OTEL_EXPORTER_OTLP_ENDPOINT, a refusal by a flag not as a failure", async () => {
    const [store, provider, mounted] = [await startTraceStore(), await paymentProvider(), await mountedFlags(flagsFile({}, OFF))];
    cleanups.push(() => store.close());
    const { deposit, withdraw } = await start({ ...provider.settings, RUNTIME_CONFIG_DIR: mounted.dir, OTEL_EXPORTER_OTLP_ENDPOINT: store.url, SERVICE_VERSION: "c0ffee" });
    expect(await deposit("traced")).toMatchObject({ status: "pending" });
    expect(await withdraw("refused")).toMatchObject({ status: 503, code: "withdrawals_paused" });

    const named = (name: string) => store.spans().find((span) => span.name === name);
    await vi.waitFor(() => expect([named("POST /v1/deposits"), named("POST /v1/withdrawals")]).not.toContain(undefined), PATIENT);
    const [request, refused] = [named("POST /v1/deposits"), named("POST /v1/withdrawals")];
    expect(request).toMatchObject({ kind: "server", failed: false, attributes: { "tenant.id": TENANT_A } });
    // The signing keys for the first token, then the provider.
    const calls = store.spans().filter(({ kind, parentSpanId }) => kind === "client" && parentSpanId === request?.spanId);
    expect(calls.map(({ name }) => name)).toEqual(["GET 127.0.0.1", "POST 127.0.0.1"]);
    expect(provider.received[0]?.headers["traceparent"]).toBe(`00-${request?.traceId}-${calls[1]?.spanId}-01`);
    expect(refused).toMatchObject({ failed: false, attributes: { "http.response.status_code": 503 } });
    expect(store.resources()).toContainEqual(expect.objectContaining({ "service.name": "payments", "service.version": "c0ffee" }));
  });

  it("sends the last traces when it stops, with the statements of each request", async () => {
    const [store, postgres] = [await startTraceStore(), await database()];
    cleanups.push(() => store.close());
    const { get, stop } = await start({ ...postgres.settings, OTEL_EXPORTER_OTLP_ENDPOINT: store.url });
    expect(await get(SOME_DEPOSIT)).toMatchObject({ code: "tenant_not_ready" });
    await stop();
    cleanups.pop();

    const request = store.spans().find(({ name }) => name === "GET /v1/deposits/:id");
    const statements = store.spans().filter(({ parentSpanId, attributes }) => parentSpanId === request?.spanId && attributes["db.system.name"] !== undefined);
    expect(statements.map(({ name }) => name)).toEqual(["pool.connect", "BEGIN", "SELECT shared.tenant_registry", "ROLLBACK"]);
  });

  it("leaves nothing running behind when it stops", async () => {
    const [postgres, broker, mounted] = [await database(), await runningBroker(), await mountedFlags(flagsFile())];
    const { stop } = await start({ ...postgres.settings, ...broker.settings, RUNTIME_CONFIG_DIR: mounted.dir });
    await broker.found();
    await stop();
    cleanups.pop();

    await vi.waitFor(() => expect({ broker: broker.open, database: postgres.open }).toEqual({ broker: 0, database: 0 }), PATIENT);
    await mounted.swap({ "flags.json": flagsFile(OFF) });
    await pause(400);
    expect(seen.logs.at(-1)).toMatchObject({ msg: "Stopped" });
  });
});
