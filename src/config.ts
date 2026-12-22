// Typed configuration from environment variables, checked once at start. A bad or missing setting stops the start
// with one message naming every problem; values are never printed (they may hold passwords).
// The runtime keys (ADR-037: log level, force-payout-failure) are read here as their startup values, defaults then
// environment; the watcher of RUNTIME_CONFIG_DIR/runtime.json changes them while the service runs.

import type { ResilienceSettings } from "./adapters/http/resilience.js";
import { isUuid } from "./domain/ids.js";

/** The file in RUNTIME_CONFIG_DIR that holds the runtime keys. */
export const RUNTIME_CONFIG_FILE_NAME = "runtime.json";

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

/** The payment provider. Null only in a local run, which uses an in-memory provider. */
export interface ProviderConfig {
  baseUrl: string;
  /** The one merchant's key (a Secret). */
  apiKey: string;
  /** Signs the provider's webhooks (a Secret). */
  webhookSecret: string;
}

/**
 * Trading's debit and the service token it needs: trading's base URL, and the client "payments" at the realm's token
 * endpoint. Null only in a local run, which uses an in-memory trading.
 */
export interface TradingConfig {
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  /** A Secret. */
  clientSecret: string;
}

/** Where the payment page sends the buyer back. Settings only: a request never chooses them. */
export interface CheckoutConfig {
  successUrl: string;
  cancelUrl: string;
}

export interface AuthConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  rolesClaim: string;
  tenantClaim: string;
}

export interface Config {
  /** "local" allows in-memory replacements; any other value (default "production") requires every setting. */
  appEnv: string;
  isLocal: boolean;
  port: number;
  /** Where the listener of GET /metrics binds; never the API port. */
  metricsPort: number;
  logLevel: string;
  /** Null only in local mode: the service then keeps its data in memory. */
  databaseUrl: string | null;
  databasePoolMax: number;
  /** The longest one statement may take, waits for a lock included. */
  databaseStatementTimeoutMs: number;
  /** When the service refuses requests at the door: too many in progress, or an event loop that lags this much. */
  load: { maxInFlight: number; maxInFlightPerTenant: number; maxEventLoopDelayMs: number };
  /** Null only in local mode: events are then logged instead of published. */
  natsUrl: string | null;
  provider: ProviderConfig | null;
  trading: TradingConfig | null;
  /** The longest one HTTP attempt may take, by who is called. */
  timeouts: { providerMs: number; tradingMs: number; keycloakMs: number };
  /** Retries, circuit and concurrency limit of the calls to each of them (src/adapters/http/resilience.ts). */
  outgoing: Required<Pick<ResilienceSettings, "attempts" | "retryInitialMs" | "retryMaxMs" | "budgetMs" | "breakerOpenMs" | "maxConcurrent">>;
  checkout: CheckoutConfig;
  auth: AuthConfig;
  /** Tenants that get their schema at start; a local run only, which has no broker to deliver TenantCreated. */
  localTenantIds: string[];
  /** Runtime key: payments declines payouts itself (the refund path of the saga). This is its startup value. */
  forcePayoutFailure: boolean;
  /** The runtime keys the environment set: they win over the watched file. */
  runtimeKeysFromEnv: ("forcePayoutFailure" | "logLevel")[];
  /** The mounted directory of runtime.json; null: no file is watched and the startup values stay. */
  runtimeConfigDir: string | null;
  /** The file is also read this often, since a ConfigMap update swaps a link that a watch can miss. */
  runtimeConfigPollMs: number;
  /** The relay's pause between two looks at an empty outbox. */
  outboxPollMs: number;
  /** The background jobs' pause when nothing more is due (deposit checks, debit retries, payouts). */
  jobPollMs: number;
  /**
   * How long the PAYMENTS stream keeps a message, and the outbox a published row; the same in every service, so one
   * deployed later still reads the older events.
   */
  streamMaxAgeDays: number;
  /**
   * After SIGTERM the service answers 503 on the readiness probe and keeps serving for this long, so the load balancer
   * and the endpoints stop sending requests; only then does it close the server, the loops and the pools.
   */
  shutdownDelayMs: number;
}

/** Longest drain delay: with the 10 seconds a shutdown may take after it, it ends inside the chart's 30 seconds. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

// Settings of a local run: a Keycloak on port 8081 (tokens are verified there too) and the web app's dev server.
const LOCAL_AUTH = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};
const LOCAL_CHECKOUT: CheckoutConfig = {
  successUrl: "http://localhost:5173/deposits/success",
  cancelUrl: "http://localhost:5173/deposits/cancelled",
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const text = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const flag = (name: string, fallback: boolean): boolean => {
    const value = text(name);
    if (value === undefined) return fallback;
    if (value === "true" || value === "false") return value === "true";
    problems.push(`${name} must be true or false`);
    return fallback;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };
  const url = (name: string, protocols: readonly string[], value: string | undefined): string | null => {
    if (value === undefined) return null;
    try {
      const parsed = new URL(value);
      // Database and broker connection strings carry credentials; an http(s) URL never may.
      const credentialsAllowed = protocols.every((protocol) => !protocol.startsWith("http"));
      if (protocols.includes(parsed.protocol) && (credentialsAllowed || (parsed.username === "" && parsed.password === ""))) return value;
    } catch {
      // Reported below.
    }
    problems.push(`${name} must be a URL starting with ${protocols.map((p) => `${p}//`).join(" or ")}`);
    return null;
  };

  const appEnv = text("APP_ENV") ?? "production";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(appEnv)) problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";
  const required = (name: string, hint: string): string | undefined => {
    const value = text(name);
    if (value === undefined && !isLocal) problems.push(`${name} is required (${hint}); only APP_ENV=local may leave it out`);
    return value;
  };

  const logLevel = text("LOG_LEVEL") ?? "info";
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(", ")}`);

  const databaseUrl = url("DATABASE_URL", ["postgres:", "postgresql:"], required("DATABASE_URL", "the connection string of the service's PostgreSQL database"));
  const natsUrl = url("NATS_URL", ["nats:", "tls:"], required("NATS_URL", "the NATS server"));

  // The provider's address, its API key and the webhook secret come as a set: all three, or none in a local run.
  const providerUrl = url("PROVIDER_BASE_URL", ["http:", "https:"], required("PROVIDER_BASE_URL", "the base URL of the payment provider"));
  const providerSecrets = { PROVIDER_API_KEY: text("PROVIDER_API_KEY"), WEBHOOK_SECRET: text("WEBHOOK_SECRET") };
  const providerSet = text("PROVIDER_BASE_URL") !== undefined;
  for (const [name, value] of Object.entries(providerSecrets)) {
    if (providerSet && value === undefined) problems.push(`${name} is required with PROVIDER_BASE_URL`);
    if (!providerSet && value !== undefined) problems.push(`${name} is set but PROVIDER_BASE_URL is not`);
  }
  const { PROVIDER_API_KEY: apiKey, WEBHOOK_SECRET: webhookSecret } = providerSecrets;
  const provider = providerUrl !== null && apiKey !== undefined && webhookSecret !== undefined ? { baseUrl: providerUrl, apiKey, webhookSecret } : null;

  // Trading's address and the token for it come as a set too; the client id has a default, the secret has none.
  const tradingUrl = url("TRADING_BASE_URL", ["http:", "https:"], required("TRADING_BASE_URL", "the base URL of trading, for the debit of a withdrawal"));
  const tokenUrl = url("KEYCLOAK_TOKEN_URL", ["http:", "https:"], required("KEYCLOAK_TOKEN_URL", "the realm's token endpoint, for the service token payments sends to trading"));
  const clientSecret = text("KEYCLOAK_CLIENT_SECRET");
  const tradingSet = ["TRADING_BASE_URL", "KEYCLOAK_TOKEN_URL"].filter((name) => text(name) !== undefined);
  if (tradingSet.length === 1) problems.push(`TRADING_BASE_URL and KEYCLOAK_TOKEN_URL go together, but only ${tradingSet[0]} is set`);
  if (tradingSet.length > 0 && clientSecret === undefined) problems.push("KEYCLOAK_CLIENT_SECRET is required with KEYCLOAK_TOKEN_URL");
  if (tradingSet.length === 0 && clientSecret !== undefined) problems.push("KEYCLOAK_CLIENT_SECRET is set but KEYCLOAK_TOKEN_URL is not");
  const trading =
    tradingUrl !== null && tokenUrl !== null && clientSecret !== undefined
      ? { baseUrl: tradingUrl, tokenUrl, clientId: text("KEYCLOAK_CLIENT_ID") ?? "payments", clientSecret }
      : null;

  // What a local run may leave out falls back to the local stand-ins above.
  const orLocal = (name: string, local: string, hint: string): string => required(name, hint) ?? local;
  const httpUrlOrLocal = (name: string, local: string, hint: string): string => url(name, ["http:", "https:"], orLocal(name, local, hint)) ?? local;
  const checkout: CheckoutConfig = {
    successUrl: httpUrlOrLocal("DEPOSIT_SUCCESS_URL", LOCAL_CHECKOUT.successUrl, "where the payment page sends the buyer after paying"),
    cancelUrl: httpUrlOrLocal("DEPOSIT_CANCEL_URL", LOCAL_CHECKOUT.cancelUrl, "where the payment page sends the buyer after declining"),
  };
  const auth: AuthConfig = {
    jwksUrl: httpUrlOrLocal("AUTH_JWKS_URL", LOCAL_AUTH.jwksUrl, "the JWKS URL of the identity provider"),
    issuer: orLocal("AUTH_ISSUER", LOCAL_AUTH.issuer, "the issuer (iss) of the tokens"),
    audience: orLocal("AUTH_AUDIENCE", LOCAL_AUTH.audience, "the audience (aud) of the tokens"),
    rolesClaim: text("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: text("AUTH_TENANT_CLAIM") ?? "organization",
  };

  // A local run has no broker to deliver TenantCreated, so its tenants can be named up front.
  const localTenantIds = (text("LOCAL_TENANT_IDS") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  if (localTenantIds.length > 0 && !isLocal) problems.push("LOCAL_TENANT_IDS may only be set with APP_ENV=local");
  if (localTenantIds.some((id) => !isUuid(id))) problems.push("LOCAL_TENANT_IDS must be a comma-separated list of tenant ids (UUIDs)");

  const port = integer("PORT", 8080, 1, 65535);
  const metricsPort = integer("METRICS_PORT", 9464, 1, 65535);
  // The gateway routes to the API port, so /metrics must not be reachable there; and two listeners need two ports.
  if (metricsPort === port) problems.push("METRICS_PORT must differ from PORT (the API port never serves /metrics)");

  const maxInFlight = integer("MAX_REQUESTS_IN_FLIGHT", 100, 1, 10_000);
  const config: Config = {
    appEnv,
    isLocal,
    port,
    metricsPort,
    logLevel,
    databaseUrl,
    databasePoolMax: integer("DATABASE_POOL_MAX", 5, 1, 50),
    databaseStatementTimeoutMs: integer("DATABASE_STATEMENT_TIMEOUT_MS", 5000, 100, 60_000),
    load: {
      maxInFlight,
      maxInFlightPerTenant: integer("MAX_REQUESTS_IN_FLIGHT_PER_TENANT", Math.ceil(maxInFlight / 2), 1, maxInFlight),
      maxEventLoopDelayMs: integer("MAX_EVENT_LOOP_DELAY_MS", 500, 20, 10_000),
    },
    natsUrl,
    provider,
    trading,
    timeouts: {
      providerMs: integer("PROVIDER_TIMEOUT_MS", 3000, 100, 60_000),
      tradingMs: integer("TRADING_TIMEOUT_MS", 3000, 100, 60_000),
      keycloakMs: integer("KEYCLOAK_TIMEOUT_MS", 3000, 100, 60_000),
    },
    outgoing: {
      attempts: integer("OUTGOING_ATTEMPTS", 3, 1, 10),
      retryInitialMs: integer("OUTGOING_RETRY_INITIAL_MS", 250, 1, 10_000),
      retryMaxMs: integer("OUTGOING_RETRY_MAX_MS", 2000, 1, 60_000),
      budgetMs: integer("OUTGOING_BUDGET_MS", 6000, 0, 60_000),
      breakerOpenMs: integer("OUTGOING_CIRCUIT_OPEN_MS", 10_000, 100, 600_000),
      maxConcurrent: integer("OUTGOING_CONCURRENCY", 10, 1, 1000),
    },
    checkout,
    auth,
    localTenantIds: localTenantIds.map((id) => id.toLowerCase()),
    forcePayoutFailure: flag("FORCE_PAYOUT_FAILURE", false),
    runtimeKeysFromEnv: [...(text("FORCE_PAYOUT_FAILURE") === undefined ? [] : ["forcePayoutFailure" as const]), ...(text("LOG_LEVEL") === undefined ? [] : ["logLevel" as const])],
    runtimeConfigDir: text("RUNTIME_CONFIG_DIR") ?? null,
    runtimeConfigPollMs: integer("RUNTIME_CONFIG_POLL_MS", 10_000, 1000, 3_600_000),
    outboxPollMs: integer("OUTBOX_POLL_MS", 300, 50, 60_000),
    jobPollMs: integer("JOB_POLL_MS", 1000, 50, 60_000),
    streamMaxAgeDays: integer("STREAM_MAX_AGE_DAYS", 30, 1, 365),
    // A local run gets no traffic routed to it, so it does not wait.
    shutdownDelayMs: integer("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, 0, MAX_SHUTDOWN_DELAY_MS),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
