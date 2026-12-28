import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

const production = {
  DATABASE_URL: "postgres://app:pw@db:5432/payments",
  NATS_URL: "nats://nats:4222",
  AUTH_JWKS_URL: "http://keycloak:8080/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "http://keycloak:8080/realms/chance",
  AUTH_AUDIENCE: "chance",
  PROVIDER_BASE_URL: "http://payment-provider:8080",
  PROVIDER_API_KEY: "the-provider-key-itself",
  WEBHOOK_SECRET: "the-webhook-secret-itself",
  DEPOSIT_SUCCESS_URL: "https://chance.example/deposits/success",
  DEPOSIT_CANCEL_URL: "https://chance.example/deposits/cancelled",
  TRADING_GRPC_URL: "dns:///trading-grpc.prod.svc.cluster.local:8082",
  TRADING_BASE_URL: "http://trading:8081",
  KEYCLOAK_TOKEN_URL: "http://identity:8080/realms/chance/protocol/openid-connect/token",
  KEYCLOAK_CLIENT_SECRET: "the-client-secret-itself",
};

const problemsOf = (env: NodeJS.ProcessEnv): string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
};

describe("loadConfig", () => {
  it("reads a complete production configuration and applies the defaults", () => {
    expect(loadConfig(production)).toMatchObject({
      appEnv: "production",
      isLocal: false,
      port: 8080,
      metricsPort: 9464,
      logLevel: "info",
      databaseUrl: production.DATABASE_URL,
      databasePoolMax: 5,
      databaseStatementTimeoutMs: 5000,
      load: { maxInFlight: 100, maxInFlightPerTenant: 50, maxEventLoopDelayMs: 500 },
      timeouts: { providerMs: 3000, tradingMs: 3000, keycloakMs: 3000, exchangeRatesMs: 3000 },
      outgoing: { attempts: 3, retryInitialMs: 250, retryMaxMs: 2000, budgetMs: 6000, breakerOpenMs: 10_000, maxConcurrent: 20, maxConcurrentPerTenant: 10 },
      localTenantIds: [],
      forcePayoutFailure: false,
      runtimeKeysFromEnv: [],
      runtimeConfigDir: null,
      runtimeConfigPollMs: 10_000,
      outboxPollMs: 300,
      jobPollMs: 1000,
      streamMaxAgeDays: 30,
      natsUrl: production.NATS_URL,
      provider: { baseUrl: production.PROVIDER_BASE_URL, apiKey: production.PROVIDER_API_KEY, webhookSecret: production.WEBHOOK_SECRET },
      checkout: { successUrl: production.DEPOSIT_SUCCESS_URL, cancelUrl: production.DEPOSIT_CANCEL_URL },
      trading: { transport: "grpc", address: production.TRADING_GRPC_URL, tokenUrl: production.KEYCLOAK_TOKEN_URL, clientId: "payments", clientSecret: production.KEYCLOAK_CLIENT_SECRET },
      auth: { audience: "chance", rolesClaim: "realm_access.roles", tenantClaim: "organization" },
      shutdownDelayMs: 5000,
    });
  });

  it("names every missing setting of a production run at once, without printing a value", () => {
    const problems = problemsOf({ PROVIDER_API_KEY: production.PROVIDER_API_KEY });
    for (const name of ["DATABASE_URL", "NATS_URL", "PROVIDER_BASE_URL", "TRADING_GRPC_URL","KEYCLOAK_TOKEN_URL", "DEPOSIT_SUCCESS_URL", "DEPOSIT_CANCEL_URL", "AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE"]) {
      expect(problems.some((problem) => problem.startsWith(`${name} is required`)), name).toBe(true);
    }
    expect(problems.join("\n")).not.toContain(production.PROVIDER_API_KEY);
  });

  it("allows a local run with nothing set: memory and local token settings", () => {
    expect(loadConfig({ APP_ENV: "local" })).toMatchObject({
      isLocal: true,
      databaseUrl: null,
      natsUrl: null,
      provider: null,
      trading: null,
      // The web app's dev server.
      checkout: { successUrl: "http://localhost:5173/deposits/success", cancelUrl: "http://localhost:5173/deposits/cancelled" },
      shutdownDelayMs: 0,
      auth: { issuer: "http://localhost:8081/realms/chance", audience: "chance" },
    });
  });

  it("takes the provider's address, key and webhook secret only together", () => {
    const { PROVIDER_API_KEY, WEBHOOK_SECRET, ...withoutSecrets } = production;
    expect(problemsOf(withoutSecrets)).toEqual(["PROVIDER_API_KEY is required with PROVIDER_BASE_URL", "WEBHOOK_SECRET is required with PROVIDER_BASE_URL"]);
    expect(problemsOf({ ...withoutSecrets, PROVIDER_API_KEY })).toEqual(["WEBHOOK_SECRET is required with PROVIDER_BASE_URL"]);
    // In a local run a secret without the address is a mistake too: the in-memory provider would ignore it silently.
    expect(problemsOf({ APP_ENV: "local", WEBHOOK_SECRET })).toEqual(["WEBHOOK_SECRET is set but PROVIDER_BASE_URL is not"]);
    expect(loadConfig({ APP_ENV: "local", PROVIDER_BASE_URL: production.PROVIDER_BASE_URL, PROVIDER_API_KEY, WEBHOOK_SECRET }).provider).toEqual({
      baseUrl: production.PROVIDER_BASE_URL,
      apiKey: PROVIDER_API_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });
  });

  it("refuses a URL with the wrong scheme", () => {
    expect(problemsOf({ ...production, DATABASE_URL: "mysql://db/payments" })).toEqual([expect.stringContaining("DATABASE_URL must be a URL starting with postgres://")]);
    expect(problemsOf({ ...production, DEPOSIT_SUCCESS_URL: "javascript:alert(1)" })).toEqual([expect.stringContaining("DEPOSIT_SUCCESS_URL must be a URL")]);
    expect(problemsOf({ ...production, DEPOSIT_CANCEL_URL: "/deposits/cancelled" })).toEqual([expect.stringContaining("DEPOSIT_CANCEL_URL must be a URL")]);
  });

  it("takes trading's address and the service token's endpoint together, with the client secret and a client id", () => {
    const { TRADING_GRPC_URL, KEYCLOAK_TOKEN_URL, KEYCLOAK_CLIENT_SECRET } = production;
    expect(problemsOf({ ...production, KEYCLOAK_CLIENT_SECRET: undefined })).toEqual(["KEYCLOAK_CLIENT_SECRET is required with KEYCLOAK_TOKEN_URL"]);
    expect(problemsOf({ APP_ENV: "local", TRADING_GRPC_URL, KEYCLOAK_CLIENT_SECRET })).toEqual(["TRADING_GRPC_URL and KEYCLOAK_TOKEN_URL go together, but only TRADING_GRPC_URL is set"]);
    expect(problemsOf({ APP_ENV: "local", KEYCLOAK_CLIENT_SECRET })).toEqual(["KEYCLOAK_CLIENT_SECRET is set but KEYCLOAK_TOKEN_URL is not"]);
    expect(loadConfig({ APP_ENV: "local", TRADING_GRPC_URL, KEYCLOAK_TOKEN_URL, KEYCLOAK_CLIENT_SECRET, KEYCLOAK_CLIENT_ID: "payments-dev" }).trading).toMatchObject({ clientId: "payments-dev" });
  });

  describe("the transport of the debit", () => {
    const { TRADING_GRPC_URL: grpc, TRADING_BASE_URL: rest, ...neither } = production;

    it("is gRPC unless TRADING_DEBIT_TRANSPORT says rest, and needs only its own address", () => {
      const token = { tokenUrl: production.KEYCLOAK_TOKEN_URL, clientId: "payments", clientSecret: production.KEYCLOAK_CLIENT_SECRET };
      expect(loadConfig({ ...neither, TRADING_GRPC_URL: grpc }).trading).toEqual({ transport: "grpc", address: grpc, ...token });
      expect(loadConfig({ ...production, TRADING_DEBIT_TRANSPORT: "rest" }).trading).toEqual({ transport: "rest", baseUrl: rest, ...token });
      expect(loadConfig({ ...neither, TRADING_BASE_URL: rest, TRADING_DEBIT_TRANSPORT: "rest" }).trading).toMatchObject({ transport: "rest" });

      expect(problemsOf({ ...neither, TRADING_BASE_URL: rest })).toContainEqual(expect.stringMatching(/^TRADING_GRPC_URL is required/));
      expect(problemsOf({ ...neither, TRADING_GRPC_URL: grpc, TRADING_DEBIT_TRANSPORT: "rest" })).toContainEqual(expect.stringMatching(/^TRADING_BASE_URL is required/));
      expect(problemsOf({ ...production, TRADING_DEBIT_TRANSPORT: "graphql" })).toEqual(["TRADING_DEBIT_TRANSPORT must be grpc or rest"]);
    });

    it("does not fall back to the in-memory trading when a local run has the other one's address", () => {
      expect(problemsOf({ APP_ENV: "local", TRADING_BASE_URL: rest })).toEqual(["TRADING_BASE_URL is set, but the debit goes over gRPC: set TRADING_GRPC_URL or change TRADING_DEBIT_TRANSPORT"]);
      expect(problemsOf({ APP_ENV: "local", TRADING_GRPC_URL: grpc, TRADING_DEBIT_TRANSPORT: "rest" })).toEqual([
        "TRADING_GRPC_URL is set, but the debit goes over REST: set TRADING_BASE_URL or change TRADING_DEBIT_TRANSPORT",
      ]);
    });

    it.each(["trading:8082", "127.0.0.1:8125", "dns:///trading-grpc.prod.svc.cluster.local:8082"])("takes %s as the gRPC address", (address) => {
      expect(loadConfig({ ...production, TRADING_GRPC_URL: address }).trading).toMatchObject({ address });
    });

    it.each(["http://trading:8082", "https://trading:8082", "dns://trading:8082", "trading", "trading:", "trading:0", "trading:65536", "trading:8082/v1", ":8082", "tra ding:8082"])(
      "refuses %s as the gRPC address, also while the debit goes over REST",
      (address) => {
        for (const transport of ["grpc", "rest"]) {
          expect(problemsOf({ ...production, TRADING_GRPC_URL: address, TRADING_DEBIT_TRANSPORT: transport })).toEqual(["TRADING_GRPC_URL must be host:port or dns:///host:port"]);
        }
      },
    );
  });

  it("refuses an http URL with a user name or password, wherever it would end up", () => {
    expect(problemsOf({ ...production, TRADING_BASE_URL: "http://svc:pw@trading:8081" })).toEqual([expect.stringContaining("TRADING_BASE_URL must be a URL")]);
    expect(problemsOf({ ...production, PROVIDER_BASE_URL: "http://merchant:pw@payment-provider:8080" })).toEqual([expect.stringContaining("PROVIDER_BASE_URL must be a URL")]);
    expect(problemsOf({ ...production, DEPOSIT_SUCCESS_URL: "https://someone@chance.example/deposits/success" })).toEqual([expect.stringContaining("DEPOSIT_SUCCESS_URL must be a URL")]);
  });

  it("runs without the key of the exchange rates, and sends it only over https unless the run is local", () => {
    const key = "the-rates-key-itself";
    expect(loadConfig(production).exchangeRates).toBeNull();
    expect(loadConfig({ APP_ENV: "local" }).exchangeRates).toBeNull();
    expect(loadConfig({ ...production, EXCHANGE_RATE_API_KEY: key }).exchangeRates).toEqual({ baseUrl: "https://v6.exchangerate-api.com", apiKey: key });

    const plain = { EXCHANGE_RATE_API_KEY: key, EXCHANGE_RATE_API_URL: "http://localhost:9999" };
    expect(problemsOf({ ...production, ...plain })).toEqual(["EXCHANGE_RATE_API_URL must be a URL starting with https://"]);
    expect(loadConfig({ APP_ENV: "local", ...plain }).exchangeRates).toEqual({ baseUrl: plain.EXCHANGE_RATE_API_URL, apiKey: key });

    const twoLines = problemsOf({ ...production, EXCHANGE_RATE_API_KEY: "first\nsecond" });
    expect(twoLines).toEqual(["EXCHANGE_RATE_API_KEY must be plain text without spaces"]);
  });

  it("takes the policy of the outgoing calls from the environment", () => {
    const env = {
      ...production,
      PROVIDER_TIMEOUT_MS: "2000",
      TRADING_TIMEOUT_MS: "1500",
      KEYCLOAK_TIMEOUT_MS: "1000",
      EXCHANGE_RATE_TIMEOUT_MS: "4000",
      OUTGOING_ATTEMPTS: "2",
      OUTGOING_RETRY_INITIAL_MS: "50",
      OUTGOING_RETRY_MAX_MS: "500",
      OUTGOING_BUDGET_MS: "0",
      OUTGOING_CIRCUIT_OPEN_MS: "5000",
      OUTGOING_CONCURRENCY: "4",
    };
    expect(loadConfig(env)).toMatchObject({
      timeouts: { providerMs: 2000, tradingMs: 1500, keycloakMs: 1000, exchangeRatesMs: 4000 },
      outgoing: { attempts: 2, retryInitialMs: 50, retryMaxMs: 500, budgetMs: 0, breakerOpenMs: 5000, maxConcurrent: 4, maxConcurrentPerTenant: 2 },
    });
  });

  it("checks the integer settings against their ranges", () => {
    expect(problemsOf({ ...production, PORT: "0" })).toEqual(["PORT must be an integer from 1 to 65535"]);
    expect(problemsOf({ ...production, PORT: "80.5" })).toEqual(["PORT must be an integer from 1 to 65535"]);
    expect(problemsOf({ ...production, DATABASE_POOL_MAX: "100" })).toEqual(["DATABASE_POOL_MAX must be an integer from 1 to 50"]);
  });

  it.each([
    ["DATABASE_STATEMENT_TIMEOUT_MS", "0"],
    ["DATABASE_STATEMENT_TIMEOUT_MS", "60001"],
    ["MAX_REQUESTS_IN_FLIGHT", "0"],
    ["MAX_REQUESTS_IN_FLIGHT_PER_TENANT", "0"],
    ["MAX_REQUESTS_IN_FLIGHT_PER_TENANT", "101"],
    ["MAX_EVENT_LOOP_DELAY_MS", "19"],
    ["PROVIDER_TIMEOUT_MS", "0"],
    ["TRADING_TIMEOUT_MS", "60001"],
    ["OUTGOING_ATTEMPTS", "0"],
    ["OUTGOING_RETRY_INITIAL_MS", "0"],
    ["OUTGOING_RETRY_MAX_MS", "0"],
    ["OUTGOING_BUDGET_MS", "-1"],
    ["OUTGOING_CIRCUIT_OPEN_MS", "99"],
    ["OUTGOING_CONCURRENCY", "0"],
    ["OUTBOX_POLL_MS", "49"],
    ["OUTBOX_POLL_MS", "60001"],
    ["JOB_POLL_MS", "49"],
    ["JOB_POLL_MS", "60001"],
    ["STREAM_MAX_AGE_DAYS", "0"],
    ["STREAM_MAX_AGE_DAYS", "366"],
  ])("refuses %s=%s", (name, value) => {
    expect(problemsOf({ ...production, [name]: value })).toEqual([expect.stringContaining(name)]);
  });

  it("puts the metrics listener on 9464 unless METRICS_PORT says otherwise, in production and locally", () => {
    expect(loadConfig(production).metricsPort).toBe(9464);
    expect(loadConfig({ APP_ENV: "local" }).metricsPort).toBe(9464);
    expect(loadConfig({ ...production, METRICS_PORT: "9100" })).toMatchObject({ port: 8080, metricsPort: 9100 });
    for (const value of ["0", "65536", "9464.5", "metrics"]) {
      expect(problemsOf({ ...production, METRICS_PORT: value }), value).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
    }
  });

  it("refuses the same port for the API and the metrics, whichever of the two was moved", () => {
    const same = ["METRICS_PORT must differ from PORT (the API port never serves /metrics)"];
    expect(problemsOf({ ...production, METRICS_PORT: "8080" })).toEqual(same);
    expect(problemsOf({ ...production, PORT: "9464" })).toEqual(same);
    expect(problemsOf({ ...production, PORT: "7000", METRICS_PORT: "7000" })).toEqual(same);
    expect(loadConfig({ ...production, PORT: "9464", METRICS_PORT: "8080" })).toMatchObject({ port: 9464, metricsPort: 8080 });
  });

  it("takes the version from the image, and calls an empty one unknown", () => {
    expect(loadConfig({ ...production, SERVICE_VERSION: "4f2e1b3" }).version).toBe("4f2e1b3");
    for (const env of [production, { ...production, SERVICE_VERSION: "" }]) expect(loadConfig(env).version).toBe("unknown");
  });

  it("sends traces nowhere unless it is told where, and takes an http or https URL only", () => {
    for (const env of [production, { ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "" }]) expect(loadConfig(env).tracesEndpoint).toBeNull();
    expect(loadConfig({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318" }).tracesEndpoint).toBe("http://tempo:4318");
    const problems = problemsOf({ ...production, OTEL_EXPORTER_OTLP_ENDPOINT: "tempo:4318" });
    expect(problems).toEqual(["OTEL_EXPORTER_OTLP_ENDPOINT must be a URL starting with http:// or https://"]);
  });

  it("limits the drain delay to what fits the chart's 30 seconds", () => {
    expect(loadConfig({ ...production, SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS) }).shutdownDelayMs).toBe(MAX_SHUTDOWN_DELAY_MS);
    expect(problemsOf({ ...production, SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS + 1) })).toEqual([`SHUTDOWN_DELAY_MS must be an integer from 0 to ${MAX_SHUTDOWN_DELAY_MS}`]);
  });

  it("reads the runtime keys as startup values, and notes which the environment set", () => {
    expect(loadConfig({ ...production, FORCE_PAYOUT_FAILURE: "true", LOG_LEVEL: "debug" })).toMatchObject({
      forcePayoutFailure: true,
      logLevel: "debug",
      runtimeKeysFromEnv: ["forcePayoutFailure", "logLevel"],
    });
    expect(problemsOf({ ...production, FORCE_PAYOUT_FAILURE: "yes" })).toEqual(["FORCE_PAYOUT_FAILURE must be true or false"]);
  });

  it("reads where the watched file is and how often it is polled", () => {
    expect(loadConfig({ ...production, RUNTIME_CONFIG_DIR: "/etc/payments/runtime", RUNTIME_CONFIG_POLL_MS: "5000" })).toMatchObject({
      runtimeConfigDir: "/etc/payments/runtime",
      runtimeConfigPollMs: 5000,
    });
    expect(problemsOf({ ...production, RUNTIME_CONFIG_POLL_MS: "999" })).toEqual([expect.stringContaining("RUNTIME_CONFIG_POLL_MS")]);
  });

  it("names tenants to provision at start in a local run only, and only as UUIDs", () => {
    const tenant = "018F3C1E-7A00-7000-8000-0000000000AA";
    expect(loadConfig({ APP_ENV: "local", LOCAL_TENANT_IDS: ` ${tenant} , ,018f3c1e-7a00-7000-8000-0000000000bb` }).localTenantIds).toEqual([
      tenant.toLowerCase(),
      "018f3c1e-7a00-7000-8000-0000000000bb",
    ]);
    expect(problemsOf({ ...production, LOCAL_TENANT_IDS: tenant })).toEqual(["LOCAL_TENANT_IDS may only be set with APP_ENV=local"]);
    expect(problemsOf({ APP_ENV: "local", LOCAL_TENANT_IDS: "acme" })).toEqual([expect.stringContaining("LOCAL_TENANT_IDS must be")]);
  });

  it("refuses an APP_ENV that is not lowercase words", () => {
    expect(problemsOf({ ...production, APP_ENV: "Prod!" })).toEqual(["APP_ENV must be lowercase letters, digits and dashes"]);
  });

  it("does not take the token settings from a local default outside a local run", () => {
    expect(problemsOf({ ...production, AUTH_ISSUER: "" })).toEqual([expect.stringContaining("AUTH_ISSUER is required")]);
    expect(loadConfig({ ...production, AUTH_ROLES_CLAIM: "roles", AUTH_TENANT_CLAIM: "tenant" }).auth).toMatchObject({ rolesClaim: "roles", tenantClaim: "tenant" });
  });
});

describe("the settings in files of SECRETS_DIR", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "payments-secrets-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("are the same to the service as variables, for every one the Secret holds", () => {
    const { DATABASE_URL, PROVIDER_API_KEY, WEBHOOK_SECRET, KEYCLOAK_CLIENT_SECRET, ...variables } = production;
    const files = { DATABASE_URL, PROVIDER_API_KEY, WEBHOOK_SECRET, KEYCLOAK_CLIENT_SECRET };
    expect(problemsOf({ ...variables, SECRETS_DIR: dir })).toHaveLength(4);

    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), `${value}\n`);

    expect(loadConfig({ ...variables, SECRETS_DIR: dir })).toEqual(loadConfig(production));
  });

  it("win over a variable, and a wrong one is named without its value", () => {
    writeFileSync(join(dir, "WEBHOOK_SECRET"), "the-secret-of-the-file");
    expect(loadConfig({ ...production, SECRETS_DIR: dir }).provider?.webhookSecret).toBe("the-secret-of-the-file");

    writeFileSync(join(dir, "DATABASE_URL"), "mysql://payments:pw-of-the-file@db/payments");
    expect(problemsOf({ ...production, SECRETS_DIR: dir }).join()).toMatch(/^DATABASE_URL must be (?!.*pw-of-the-file)/);
  });

  it("stop the start when the directory is not there, with its name beside the other problems", () => {
    const gone = join(dir, "gone");
    expect(problemsOf({ ...production, SECRETS_DIR: gone, PORT: "none" })).toEqual([
      `SECRETS_DIR: the directory ${gone} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });
});
