import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { JWTVerifyGetKey } from "jose";
import { FakePaymentProvider } from "../../src/adapters/memory/fake-provider.js";
import { FakeTrading } from "../../src/adapters/memory/fake-trading.js";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { keptTraces } from "../../src/adapters/tracing/kept.js";
import { webhookSignature } from "../../src/domain/webhook-signature.js";
import { createLogger } from "../../src/logger.js";
import { createUseCases } from "../../src/usecases/application.js";
import type { FlagName } from "../../src/usecases/flags.js";
import type { Caller, Clock, DepositOutcome, FeatureFlags, FlagSubject, IdGenerator, Logger, MoneyCounters, PaymentsDeps, RuntimeSettings, WithdrawalOutcome } from "../../src/usecases/ports.js";
import type { TenantCaller } from "../../src/usecases/support.js";
import { parseAmount } from "../../src/domain/amount.js";
import { Conflict, IdempotencyKeyReused, NotFound, Unavailable, ValidationFailed, guardDomain } from "../../src/usecases/errors.js";
import { authenticate, requireAuth, tenantUserOf } from "../../src/web/auth.js";
import type { AuthOptions } from "../../src/web/auth.js";
import { buildApp } from "../../src/web/app.js";
import type { WebDeps } from "../../src/web/app.js";
import { AUDIENCE, ISSUER, createTestKeys } from "./tokens.js";

/** Keeps every log call, so a test can look at what was logged. */
export class RecordingLogger implements Logger {
  readonly lines: Array<{ level: string; fields: object; message: string | undefined }> = [];
  info(fields: object, message?: string): void {
    this.lines.push({ level: "info", fields, message });
  }
  warn(fields: object, message?: string): void {
    this.lines.push({ level: "warn", fields, message });
  }
  error(fields: object, message?: string): void {
    this.lines.push({ level: "error", fields, message });
  }
}

export const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000aa";
export const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000bb";

/** A clock that moves only when the test says so. */
export class TestClock implements Clock {
  constructor(private current = new Date("2026-11-01T10:00:00.000Z")) {}

  now(): Date {
    return new Date(this.current);
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** UUIDv7-shaped ids that count up: ...0001, ...0002. */
export class SequentialIds implements IdGenerator {
  private last = 0;

  newId(): string {
    return `018f3c1e-7a00-7000-8000-${String(++this.last).padStart(12, "0")}`;
  }
}

/** The caller of a request, with ids that say which one (n). */
export const caller = (userId = "user-1", n = 1): Caller => ({ userId, correlationId: `corr-${n}`, causationId: `req-${n}` });

/** A trader of a tenant, as the money routes pass one to the use cases. */
export const tenantCaller = (userId = "user-1", tenantId = TENANT_A, n = 1): TenantCaller => ({ ...caller(userId, n), tenantId });

/** The runtime keys, set by hand. */
export class TestSettings implements RuntimeSettings {
  payoutsFail = false;
  forcePayoutFailure(): boolean {
    return this.payoutsFail;
  }
}

/** The feature flags, on until a test turns one off, for everybody or for one organization. */
export class TestFlags implements FeatureFlags {
  private readonly off = new Set<string>();

  turn(flag: FlagName, state: "on" | "off", tenantId = "everybody"): void {
    if (state === "off") this.off.add(`${flag} ${tenantId}`);
    else this.off.delete(`${flag} ${tenantId}`);
  }

  isOn(flag: FlagName, { tenantId }: FlagSubject): Promise<boolean> {
    return Promise.resolve(!this.off.has(`${flag} everybody`) && !this.off.has(`${flag} ${tenantId}`));
  }
}

/** Keeps what was counted, in order. */
export class RecordingCounters implements MoneyCounters {
  readonly counted: string[] = [];
  deposit(outcome: DepositOutcome, amount: number): void {
    this.counted.push(`deposit ${outcome} ${amount}`);
  }
  withdrawal(outcome: WithdrawalOutcome, amount: number): void {
    this.counted.push(`withdrawal ${outcome} ${amount}`);
  }
  refused(flag: FlagName): void {
    this.counted.push(`${flag} refused`);
  }
}

export const WEBHOOK_SECRET = "webhook-secret-of-the-tests";

export const CHECKOUT = { successUrl: "https://chance.example/deposits/success", cancelUrl: "https://chance.example/deposits/cancelled" };

/** Everything the use cases depend on, in memory and on a test clock, for tests to look into and steer. */
export function createCore() {
  const store = new MemoryStore();
  const clock = new TestClock();
  const ids = new SequentialIds();
  const logger = new RecordingLogger();
  const provider = new FakePaymentProvider({ now: () => clock.now() });
  const trading = new FakeTrading();
  const settings = new TestSettings();
  const flags = new TestFlags();
  const counters = new RecordingCounters();
  const deps: PaymentsDeps = { store, clock, ids, logger, provider, trading, settings, flags, counters, traces: keptTraces, checkout: CHECKOUT, openDeposits: { perUser: 5, perTenant: 200 }, perHour: { perUser: 30, perTenant: 500 } };
  // What the relay would publish; tests drain the outbox into it.
  const publisher = new MemoryEventPublisher();
  return { store, clock, ids, logger, provider, trading, settings, flags, counters, deps, publisher };
}

/** Gives the tenants their schema, as their TenantCreated would. */
export async function provisionTenants(core: ReturnType<typeof createCore>, ...tenantIds: string[]): Promise<void> {
  for (const tenantId of tenantIds) await core.store.transaction((repositories) => repositories.tenants.provision(tenantId, core.clock.now()));
}

/**
 * Routes that exist only in tests: they exercise the guards and the error mapping of the web layer before the real
 * routes exist. Registered on the application before it is ready.
 */
export function addProbeRoutes(app: FastifyInstance, auth: AuthOptions): void {
  const onRequest = authenticate(auth);
  app.get("/_probe/whoami", { onRequest }, (request) => ({ userId: requireAuth(request).userId }));
  app.get("/_probe/me", { onRequest }, (request) => tenantUserOf(request.auth));
  app.get("/_probe/unavailable", { onRequest }, () => {
    throw new Unavailable("provider_unavailable", "The payment provider is down", 7);
  });
  app.get("/_probe/conflict", { onRequest }, () => {
    throw new Conflict("already_settled", "The deposit is settled already");
  });
  app.get("/_probe/reused", { onRequest }, () => {
    throw new IdempotencyKeyReused();
  });
  app.get("/_probe/not-found", { onRequest }, () => {
    throw new NotFound("deposit_not_found", "Deposit not found");
  });
  app.get("/_probe/invalid", { onRequest }, () => {
    throw new ValidationFailed([{ field: "amount", message: "is required" }]);
  });
  // ?amount=... as a string on purpose: the domain refuses anything but a number.
  app.get<{ Querystring: { amount?: string } }>("/_probe/amount", { onRequest }, (request) => ({
    amount: guardDomain(() => parseAmount(request.query.amount === undefined ? undefined : Number(request.query.amount))),
  }));
  app.get("/_probe/boom", { onRequest }, () => {
    throw new Error("something unexpected");
  });
  // An error with a status, as Fastify and its plugins raise them.
  app.get<{ Params: { status: string } }>("/_probe/status/:status", (request) => {
    throw Object.assign(new Error("Raised with a status"), { statusCode: Number(request.params.status) });
  });
}

/** For the tests of anything else: on a busy machine the test itself makes the event loop lag. */
export const NEVER_BUSY = { maxEventLoopDelayMs: Number.POSITIVE_INFINITY };

/**
 * The web application with real JWT verification against a local key. It records metrics and traces only when given
 * `metrics` and `tracing`, and takes the default number of requests at a time unless given `load`; it never refuses one
 * for a lagging event loop.
 */
export async function createHarness(options: { probes?: boolean; logLevel?: string; refusedConsumers?: string[] } & Pick<WebDeps, "metrics" | "tracing" | "load"> & Partial<Pick<PaymentsDeps, "perHour">> = {}) {
  const core = createCore();
  await provisionTenants(core, TENANT_A, TENANT_B);
  const keys = await createTestKeys();
  const logLines: string[] = [];
  // The key resolver can be made to fail like a JWKS download that does not work (see failKeys).
  let keyFailure: unknown = null;
  const getKey: JWTVerifyGetKey = async (header, token) => {
    // Some tests reject with something that is no Error (a string), as a misbehaving key resolver could.
    if (keyFailure !== null) throw keyFailure as Error;
    return await keys.getKey(header, token);
  };
  let draining = false;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const auth: AuthOptions = { issuer: ISSUER, audience: AUDIENCE, getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" };
  const app = buildApp({
    logger: createLogger(options.logLevel ?? "info", "test", sink),
    auth,
    health: { ping: () => core.store.ping(), isDraining: () => draining, refusedConsumers: () => options.refusedConsumers ?? [] },
    useCases: createUseCases({ ...core.deps, perHour: options.perHour ?? core.deps.perHour }),
    webhook: { secret: WEBHOOK_SECRET, nowSeconds: () => Math.floor(core.clock.now().getTime() / 1000) },
    metrics: options.metrics,
    tracing: options.tracing,
    load: { ...NEVER_BUSY, ...options.load },
  });
  if (options.probes) addProbeRoutes(app, auth);
  await app.ready();

  /** Authorization header with a token of the given claims. */
  async function bearer(tokenOptions?: Parameters<typeof keys.sign>[0]) {
    return { authorization: `Bearer ${await keys.sign(tokenOptions)}` };
  }

  /**
   * Posts a webhook as the provider would: `body` (an object, or text sent as it is) signed with the secret at the test
   * clock's time, unless `signature` gives the header instead (null: none); in the trace of `traceparent`, if there is one.
   */
  async function webhook(body: unknown, options: { signature?: string | null; traceparent?: string } = {}) {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const t = String(Math.floor(core.clock.now().getTime() / 1000));
    const signature = options.signature === undefined ? `t=${t},v1=${webhookSignature(WEBHOOK_SECRET, t, raw).toString("hex")}` : options.signature;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (signature !== null) headers["provider-signature"] = signature;
    if (options.traceparent !== undefined) headers["traceparent"] = options.traceparent;
    const response = await app.inject({ method: "POST", url: "/v1/webhooks/payment-provider", headers, payload: raw });
    return { status: response.statusCode, headers: response.headers, body: response.json<Record<string, any>>() };
  }

  /** From now on the key resolver rejects with this error; null makes it work again. */
  const failKeys = (error: unknown): void => {
    keyFailure = error;
  };
  /** Acts as if the process got SIGTERM and is in the drain delay (or runs normally again). */
  const setDraining = (value: boolean): void => {
    draining = value;
  };

  return { ...core, app, keys, bearer, webhook, logLines, failKeys, setDraining };
}
