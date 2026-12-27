import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations, tenantSchemaName } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { createLogger } from "../../src/logger.js";
import { createUseCases } from "../../src/usecases/application.js";
import { buildApp } from "../../src/web/app.js";
import { openapi } from "../support/contracts.js";
import { NEVER_BUSY, TENANT_A, TENANT_B, createCore } from "../support/harness.js";
import { AUDIENCE, ISSUER, createTestKeys } from "../support/tokens.js";

// Needs a Docker daemon: "npm run test:integration", not part of "npm test". Real tokens and a real PostgreSQL: the
// schemas are what keeps the tenants apart, so the in-memory store would prove nothing.

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
/** The operations that need a token, by operationId. */
const guarded = Object.values(openapi["paths"] as Record<string, Record<string, { operationId: string; security?: unknown[] }>>)
  .flatMap((item) => Object.entries(item).filter(([method]) => METHODS.has(method)))
  .map(([, operation]) => operation)
  .filter(({ security }) => security?.length !== 0)
  .map(({ operationId }) => operationId);

/** One person who trades in both organizations: only the tenant of the token differs. */
const USER = "user-1";
const UNKNOWN_ID = "018f3c1e-7a00-7000-8000-000000000404";

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let app: FastifyInstance;
let keys: Awaited<ReturnType<typeof createTestKeys>>;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").withDatabase("payments").start();
  pool = createPool(container.getConnectionUri(), 4);
  const core = createCore();
  await runMigrations(pool, core.logger);
  store = new PostgresStore(pool, core.logger);
  for (const tenant of [TENANT_A, TENANT_B]) await store.transaction((r) => r.tenants.provision(tenant, core.clock.now()));
  keys = await createTestKeys();
  app = buildApp({
    logger: createLogger("silent", "test"),
    auth: { issuer: ISSUER, audience: AUDIENCE, getKey: keys.getKey, rolesClaim: "realm_access.roles", tenantClaim: "organization" },
    health: { ping: () => store.ping(), isDraining: () => false, refusedConsumers: () => [] },
    useCases: createUseCases({ ...core.deps, store }),
    webhook: { secret: null, nowSeconds: () => Math.floor(core.clock.now().getTime() / 1000) },
    load: NEVER_BUSY,
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await container?.stop();
});

/** A request of USER with the token of one tenant, as its admin: the strongest role a stranger can have. */
async function as(tenant: string, method: "GET" | "POST", url: string, { key, amount = 500 }: { key?: string; amount?: number } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${await keys.sign({ sub: USER, roles: ["tenant-admin"], organization: [tenant] })}` };
  if (key !== undefined) headers["idempotency-key"] = key;
  const response = await app.inject({ method, url, headers, ...(method === "POST" ? { payload: { amount } } : {}) });
  return { status: response.statusCode, body: response.json<Record<string, any>>() };
}

const rowsOf = async (tenant: string, table: string) => (await pool.query(`SELECT * FROM ${tenantSchemaName(tenant)}.${table} ORDER BY id`)).rows;

/** What a new row of either collection answers: a withdrawal still has its payout ahead. */
const CREATED: Record<string, number> = { "/v1/deposits": 201, "/v1/withdrawals": 202 };

/** A's row stays hidden from B behind the answer an id nobody has gets, and untouched. */
async function hiddenFromB(collection: string, table: string, key: string) {
  const created = await as(TENANT_A, "POST", collection, { key });
  expect(created.status).toBe(CREATED[collection]);
  const before = await rowsOf(TENANT_A, table);

  const foreign = await as(TENANT_B, "GET", `${collection}/${created.body["id"]}`);
  const unknown = await as(TENANT_B, "GET", `${collection}/${UNKNOWN_ID}`);

  expect(foreign.status).toBe(404);
  expect({ ...foreign.body, instance: null, correlationId: null }).toEqual({ ...unknown.body, instance: null, correlationId: null });
  expect((await as(TENANT_A, "GET", `${collection}/${created.body["id"]}`)).status).toBe(200);
  expect(await rowsOf(TENANT_A, table)).toEqual(before);
}

/** The same key in B opens B's own row instead of answering with A's, and each row lands in its tenant's schema. */
async function keysApart(collection: string, table: string, key: string) {
  const ofA = await as(TENANT_A, "POST", collection, { key });
  const ofB = await as(TENANT_B, "POST", collection, { key, amount: 700 });

  expect([ofA.status, ofB.status]).toEqual([CREATED[collection], CREATED[collection]]);
  expect(ofB.body).toMatchObject({ amount: 700 });
  const [idsOfA, idsOfB] = [await rowsOf(TENANT_A, table), await rowsOf(TENANT_B, table)].map((rows) => rows.map((row) => row.id as string));
  expect(idsOfA).toContain(ofA.body["id"]);
  expect(idsOfA).not.toContain(ofB.body["id"]);
  expect(idsOfB).toContain(ofB.body["id"]);
  expect(idsOfB).not.toContain(ofA.body["id"]);
}

/** Nobody's data: both tenants read the one row, and it says nothing about either. */
async function sameForAll() {
  const rates = { USD: 1.17, GBP: 0.87, CHF: 0.93 };
  await store.repositories.exchangeRates.save({ rates, publishedAt: new Date("2026-11-01T00:00:00.000Z"), nextAt: new Date("2026-11-02T00:00:00.000Z") });
  for (const tenant of [TENANT_A, TENANT_B]) {
    expect(await as(tenant, "GET", "/v1/exchange-rates")).toEqual({ status: 200, body: { base: "EUR", rates, publishedAt: "2026-11-01T00:00:00.000Z" } });
  }
}

const cases: Record<string, () => Promise<void>> = {
  createDeposit: () => keysApart("/v1/deposits", "deposits", "same-key"),
  getDeposit: () => hiddenFromB("/v1/deposits", "deposits", "deposit-of-a"),
  createWithdrawal: () => keysApart("/v1/withdrawals", "withdrawals", "same-key"),
  getWithdrawal: () => hiddenFromB("/v1/withdrawals", "withdrawals", "withdrawal-of-a"),
  getExchangeRates: sameForAll,
};

describe("a tenant never reaches another one's data", () => {
  it("has a case for every operation behind a token", () => {
    expect(Object.keys(cases).sort()).toEqual([...guarded].sort());
  });

  it.each(Object.entries(cases))("%s", (_operation, isolated) => isolated());
});
