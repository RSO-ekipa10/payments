import { join } from "node:path";
import type pg from "pg";
import { RuntimeConfig } from "./adapters/config/runtime-config.js";
import { ExchangeRateClient } from "./adapters/exchange-rates/exchange-rate-client.js";
import { ExchangeRateRefresher } from "./adapters/exchange-rates/refresher.js";
import { startFeatureFlags } from "./adapters/flags/feature-flags.js";
import { JobRunner } from "./adapters/jobs/job-runner.js";
import { ClientCredentialsToken } from "./adapters/keycloak/client-credentials-token.js";
import { FakePaymentProvider } from "./adapters/memory/fake-provider.js";
import { FakeTrading } from "./adapters/memory/fake-trading.js";
import { MemoryEventPublisher } from "./adapters/memory/memory-publisher.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { createMoneyCounters } from "./adapters/metrics/money-counters.js";
import { registerOutboxAge } from "./adapters/metrics/outbox-age.js";
import { NatsEventConsumer } from "./adapters/nats/nats-event-consumer.js";
import { NatsEventPublisher } from "./adapters/nats/nats-event-publisher.js";
import { OutboxRelay } from "./adapters/outbox/relay.js";
import { MIGRATIONS_DIRS, runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createMigrationPool, createPool } from "./adapters/postgres/postgres-store.js";
import { SchemaRecheck } from "./adapters/postgres/schema-recheck.js";
import { databaseUnavailable } from "./adapters/postgres/unavailable.js";
import { PaymentProviderClient } from "./adapters/provider/payment-provider-client.js";
import { DAY_MS, idRetentionMs } from "./adapters/retention.js";
import { randomIds, systemClock } from "./adapters/system.js";
import { traceDatabase } from "./adapters/tracing/database.js";
import { keptTraces } from "./adapters/tracing/kept.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { TradingClient } from "./adapters/trading/trading-client.js";
import { TradingGrpcClient } from "./adapters/trading/trading-grpc-client.js";
import { ConfigError, FLAGS_FILE_NAME, LOG_LEVELS, RUNTIME_CONFIG_FILE_NAME, loadConfig } from "./config.js";
import { CONSUMED_EVENTS } from "./domain/events.js";
import { createLogger } from "./logger.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import { createUseCases } from "./usecases/application.js";
import { TENANT_CREATED_CONSUMER, WITHDRAWAL_REFUNDED_CONSUMER, tenantCreatedHandler, withdrawalRefundedHandler } from "./usecases/consumers.js";
import { FLAG_DEFAULTS } from "./usecases/flags.js";
import type { EventPublisher, Logger, PaymentProvider, PaymentsDeps, Store, Trading } from "./usecases/ports.js";
import { buildApp } from "./web/app.js";
import { tenantOfRequest } from "./web/auth.js";
import { refusedByFlag } from "./web/problems.js";
import { signingKeys } from "./web/signing-keys.js";

// Composition root: configuration -> adapters -> use cases -> web application. Nothing else wires things together.

// The database may come up after the service (a fresh cluster): migrations are tried for about 30 s.
const MIGRATION_ATTEMPTS = 10;
const MIGRATION_RETRY_MS = 3000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function migrate(databaseUrl: string, logger: Logger): Promise<void> {
  const pool = createMigrationPool(databaseUrl);
  pool.on("error", (error) => logger.warn({ err: error }, "The connection for the migrations failed while idle"));
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await runMigrations(pool, logger);
        return;
      } catch (error) {
        if (attempt >= MIGRATION_ATTEMPTS) throw error;
        logger.warn({ attempt, err: error }, "The database is not ready for migrations, trying again");
        await sleep(MIGRATION_RETRY_MS);
      }
    }
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel, config.version);
  const started = exitWhileStarting(process, logger, (code) => process.exit(code));
  logger.info({ appEnv: config.appEnv }, "Starting payments");
  const tracing = await startTracing({
    service: "payments",
    version: config.version,
    endpoint: config.tracesEndpoint,
    tenantOf: tenantOfRequest,
    refusedOnPurpose: refusedByFlag,
    logger,
  });

  // Two files of one mounted directory change while the service runs: the runtime keys (ADR-037), of which the log level
  // applies at once and force-payout-failure is asked by the code that sends payouts, and the feature flags (ADR-073).
  const { runtimeConfigDir, runtimeConfigPollMs: pollMs } = config;
  const mounted = (file: string): string | null => (runtimeConfigDir === null ? null : join(runtimeConfigDir, file));
  const runtimeConfig = new RuntimeConfig({
    path: mounted(RUNTIME_CONFIG_FILE_NAME),
    pollMs,
    startup: { forcePayoutFailure: config.forcePayoutFailure, logLevel: config.logLevel },
    fromEnv: config.runtimeKeysFromEnv,
    validLogLevels: LOG_LEVELS,
    logger,
    onLogLevel: (level) => {
      logger.level = level;
    },
  });
  await runtimeConfig.start();
  const flags = await startFeatureFlags({ path: mounted(FLAGS_FILE_NAME), pollMs, logger, defaults: FLAG_DEFAULTS });

  // Adapters. Without a database (local only) everything stays in memory.
  let store: Store;
  let pool: pg.Pool | null = null;
  let recheck: SchemaRecheck | null = null;
  if (config.databaseUrl !== null) {
    pool = createPool(config.databaseUrl, config.databasePoolMax, config.databaseStatementTimeoutMs);
    pool.on("error", (error) => logger.error({ err: error }, "An idle database connection failed"));
    traceDatabase(pool);
    await migrate(config.databaseUrl, logger);
    // On the ordinary pool: its limits end a look that hangs, and the login has no connection to spare during an update.
    const connections = pool;
    recheck = new SchemaRecheck((signal) => runMigrations(connections, logger, MIGRATIONS_DIRS, signal), logger);
    recheck.start();
    store = new PostgresStore(pool, logger);
  } else {
    logger.warn({}, "DATABASE_URL is not set: all data stays in memory (APP_ENV=local)");
    store = new MemoryStore();
  }

  let provider: PaymentProvider;
  if (config.provider !== null) {
    const { baseUrl, apiKey } = config.provider;
    provider = new PaymentProviderClient({ ...config.outgoing, timeoutMs: config.timeouts.providerMs, baseUrl, apiKey });
  } else {
    logger.warn({}, "PROVIDER_BASE_URL is not set: an in-memory payment provider stands in (APP_ENV=local)");
    provider = new FakePaymentProvider();
  }

  let trading: Trading;
  let closeTrading = (): void => undefined;
  if (config.trading !== null) {
    const { transport, tokenUrl, clientId, clientSecret } = config.trading;
    const tokens = new ClientCredentialsToken({ breakerOpenMs: config.outgoing.breakerOpenMs, timeoutMs: config.timeouts.keycloakMs, tokenUrl, clientId, clientSecret });
    const settings = { ...config.outgoing, timeoutMs: config.timeouts.tradingMs, tokens };
    if (config.trading.transport === "grpc") {
      const client = new TradingGrpcClient({ ...settings, address: config.trading.address });
      closeTrading = () => client.close();
      trading = client;
    } else {
      trading = new TradingClient({ ...settings, baseUrl: config.trading.baseUrl });
    }
    logger.info({ transport }, "Withdrawals are debited at trading");
  } else {
    logger.warn({}, "Trading's address is not set: an in-memory trading stands in (APP_ENV=local)");
    trading = new FakeTrading();
  }

  // The pool's gauges come with a database; the memory store has no pool to report.
  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });
  const counters = createMoneyCounters(metrics.registry);
  registerOutboxAge(metrics.registry, { outbox: store.repositories.outbox, clock: systemClock });

  const deps: PaymentsDeps = {
    store,
    clock: systemClock,
    ids: randomIds,
    logger,
    provider,
    trading,
    settings: runtimeConfig,
    flags,
    counters,
    traces: keptTraces,
    checkout: config.checkout,
    openDeposits: config.openDeposits,
    perHour: config.perHour,
  };
  const useCases = createUseCases(deps);

  // Local only: there is no broker to deliver their TenantCreated.
  for (const tenantId of config.localTenantIds) {
    await store.transaction((repositories) => repositories.tenants.provision(tenantId, systemClock.now()));
    logger.info({ tenantId }, "Provisioned a local tenant");
  }

  // Published events go through the outbox; the relay publishes them. The stream and the outbox keep them equally long.
  const retentionMs = config.streamMaxAgeDays * DAY_MS;
  let publisher: EventPublisher;
  let nats: NatsEventPublisher | null = null;
  if (config.natsUrl !== null) {
    nats = new NatsEventPublisher(config.natsUrl, logger, { maxAgeMs: retentionMs, maxMib: config.streamMaxMib });
    // Not awaited: the service starts without the broker, and the relay keeps trying.
    nats.ready().catch((error: unknown) => logger.warn({ err: error }, "NATS does not answer yet; the events wait in the outbox"));
    publisher = nats;
  } else {
    logger.warn({}, "NATS_URL is not set: events are only logged (APP_ENV=local)");
    publisher = new MemoryEventPublisher(logger);
  }
  const relay = new OutboxRelay({ store, publisher, clock: systemClock, logger, pollMs: config.outboxPollMs, retentionMs });
  // Deposit checks, debit retries and payouts; the ids of consumed events outlive the messages of the streams.
  const jobs = new JobRunner({ deps, pollMs: config.jobPollMs, retentionMs: idRetentionMs(config.streamMaxAgeDays) });

  // Apart from the jobs: no payment waits for an outside service that only the wallet's display needs.
  let rates: ExchangeRateRefresher | null = null;
  if (config.exchangeRates !== null) {
    const source = new ExchangeRateClient({ ...config.outgoing, timeoutMs: config.timeouts.exchangeRatesMs, ...config.exchangeRates });
    rates = new ExchangeRateRefresher({ store, clock: systemClock, logger, source });
  } else {
    logger.info({}, "EXCHANGE_RATE_API_KEY is not set: amounts are shown in euros alone");
  }

  // Consumed events: TenantCreated gives a tenant its schema, WithdrawalRefunded ends the saga of a failed payout.
  // Without NATS (local only) nothing arrives; the tenants then come from LOCAL_TENANT_IDS.
  const consumer =
    config.natsUrl === null
      ? null
      : new NatsEventConsumer(config.natsUrl, logger, [
          {
            stream: CONSUMED_EVENTS.tenantCreated.stream,
            durable: TENANT_CREATED_CONSUMER,
            filterSubject: `${CONSUMED_EVENTS.tenantCreated.subjectPrefix}.>`,
            handler: tenantCreatedHandler(deps),
          },
          {
            stream: CONSUMED_EVENTS.withdrawalRefunded.stream,
            durable: WITHDRAWAL_REFUNDED_CONSUMER,
            filterSubject: `${CONSUMED_EVENTS.withdrawalRefunded.subjectPrefix}.>`,
            handler: withdrawalRefundedHandler(deps),
          },
        ]);

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const app = buildApp({
    logger,
    metrics,
    tracing,
    isUnavailable: databaseUnavailable,
    load: config.load,
    auth: {
      issuer: config.auth.issuer,
      audience: config.auth.audience,
      getKey: signingKeys(new URL(config.auth.jwksUrl), {
        onStale: (error) => logger.warn({ err: error }, "The signing keys cannot be fetched again; the last ones stand in"),
      }),
      rolesClaim: config.auth.rolesClaim,
      tenantClaim: config.auth.tenantClaim,
    },
    health: { ping: () => store.ping(), isDraining: () => shuttingDown, refusedConsumers: () => consumer?.refused() ?? [] },
    useCases,
    webhook: { secret: config.provider?.webhookSecret ?? null, nowSeconds: () => Math.floor(Date.now() / 1000) },
  });

  // A listener of its own: the API port, which the gateway routes to, never serves /metrics.
  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");

  await app.listen({ host: "0.0.0.0", port: config.port });
  consumer?.start();
  relay.start();
  jobs.start();
  rates?.start();

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal); order and timing are in src/shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
        recheck?.cancel();
        // Not waited for: a call to a silent service can outlast the shutdown, and a refresh cut short loses nothing.
        void rates?.stop();
      },
      // The API first: a scrape that comes while it closes still reads the requests that were in flight.
      closeServer: async () => {
        await app.close();
        await metricsServer.close();
      },
      stopRelay: () => relay.stop(),
      stopJobs: async () => {
        // The consumers too, so that what they hold goes back to the broker even when a job takes long.
        await Promise.all([jobs.stop(), consumer?.stop()]);
        // Only now: the job may have been in the middle of a debit.
        closeTrading();
        runtimeConfig.stop();
        await flags.stop();
      },
      closeEvents: async () => {
        await nats?.close();
      },
      closeDatabase: async () => {
        await recheck?.stop();
        await pool?.end();
      },
      sendTraces: () => tracing.stop(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(process, shutdown);
  started();
}

main().catch((error: unknown) => {
  console.error("payments failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
