// End to end against the services of compose.yaml (README, "Run it end to end"). The script stands in for everyone
// else: the identity provider (it serves a key set and signs real tokens), the tenants service (TenantCreated), the
// buyer (the pay button of the payment page) and trading (WithdrawalRefunded). Each step is printed; the first one
// that does not come out as expected ends the run with exit code 1.
//
// Settings, all optional: PAYMENTS_URL, NATS_URL, JWKS_PORT, RUNTIME_FILE, FLAGS_FILE, AUTH_ISSUER, AUTH_AUDIENCE.
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const setting = (name, fallback) => process.env[name] || fallback;
const PAYMENTS = setting("PAYMENTS_URL", "http://127.0.0.1:8080");
const NATS = setting("NATS_URL", "nats://127.0.0.1:4222");
const JWKS_PORT = Number(setting("JWKS_PORT", "8099"));
const RUNTIME_FILE = setting("RUNTIME_FILE", fileURLToPath(new URL("../local-runtime/runtime.json", import.meta.url)));
const FLAGS_FILE = setting("FLAGS_FILE", fileURLToPath(new URL("../local-runtime/flags.json", import.meta.url)));
const ISSUER = setting("AUTH_ISSUER", "http://localhost:8081/realms/chance");
const AUDIENCE = setting("AUTH_AUDIENCE", "chance");
const TENANT = randomUUID();
const TRADER = "e2e-trader";

const say = (who, text) => console.log(`${new Date().toISOString()}  ${who.padEnd(12)} ${text}`);
class StepFailed extends Error {}
const expect = (ok, what) => {
  if (!ok) throw new StepFailed(what);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The first truthy value `read` gives within `ms`. */
async function until(what, read, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    expect(Date.now() < deadline, `${what}: not within ${ms / 1000} s`);
    await sleep(250);
  }
}

// The identity provider: one key, served on all interfaces so payments in its container reaches it.
const { publicKey, privateKey } = await generateKeyPair("RS256");
const keySet = { keys: [{ ...(await exportJWK(publicKey)), kid: "e2e", alg: "RS256", use: "sig" }] };
const identity = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(keySet)));
await new Promise((resolve) => identity.listen(JWKS_PORT, "0.0.0.0", resolve));
say("identity", `key set on port ${JWKS_PORT}`);

/** A token as Keycloak issues it under token contract v2: the role is a group of the user's one organization. */
const tokenOf = (userId) =>
  new SignJWT({ realm_access: { roles: [] }, organization: { [TENANT]: { groups: ["/trader"] } } })
    .setProtectedHeader({ alg: "RS256", kid: "e2e" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);

async function call(method, path, { userId = TRADER, body, key } = {}) {
  const headers = { authorization: `Bearer ${await tokenOf(userId)}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (key !== undefined) headers["idempotency-key"] = key;
  const response = await fetch(`${PAYMENTS}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const statusOf = async (kind, id, wanted) => {
  const { body } = await call("GET", `/v1/${kind}/${id}`);
  return body?.status === wanted ? body : null;
};

/** A new deposit, as often as it takes to be answered with `status`; says how long that took. */
async function newDeposit(status) {
  const start = Date.now();
  const { body } = await until(`a new deposit answered with ${status}`, async () => {
    const answer = await call("POST", "/v1/deposits", { body: { amount: 100 }, key: randomUUID() });
    return answer.status === status && answer;
  });
  return { body, ms: Date.now() - start };
}

const flagsBefore = await readFile(FLAGS_FILE, "utf8");
/** Deposits off for this run's organization, and as they were for all others. */
const flagsPaused = () => {
  const file = JSON.parse(flagsBefore);
  file.flags.deposits.targeting = { if: [{ in: [{ var: "tenant" }, [TENANT]] }, "off"] };
  return `${JSON.stringify(file, null, 2)}\n`;
};

const broker = await connect({ servers: NATS });
const streams = (await jetstreamManager(broker)).streams;
const js = jetstream(broker);
for (const [name, prefix] of [["TENANTS", "chance.tenants"], ["TRADING", "chance.trading"]]) {
  await streams.info(name).catch(() => streams.add({ name, subjects: [`${prefix}.>`] }));
}
/** Another service's event, as a CloudEvent with this run's tenant. */
const publish = (subject, type, data) =>
  js.publish(
    subject,
    JSON.stringify({ specversion: "1.0", id: randomUUID(), type, source: "/chance/e2e", subject: "e2e", time: new Date().toISOString(), tenantid: TENANT, correlationid: randomUUID(), data }),
  );
const published = (event) =>
  streams
    .getMessage("PAYMENTS", { last_by_subj: `chance.payments.${event}.${TENANT}` })
    .then((message) => message?.json() ?? null)
    .catch(() => null);

try {
  await publish(`chance.tenants.TenantCreated.${TENANT}`, "si.chance.tenants.TenantCreated.v1", { tenantId: TENANT, name: "E2E", slug: "e2e" });
  say("tenants", `TenantCreated ${TENANT}`);
  // 503 tenant_not_ready until the schema exists; afterwards an unknown deposit is simply not found.
  await until("the tenant's schema", async () => (await call("GET", `/v1/deposits/${randomUUID()}`)).status === 404);
  say("payments", "the tenant has its schema");

  const depositKey = `e2e-deposit-${TENANT}`;
  const created = await call("POST", "/v1/deposits", { body: { amount: 2500 }, key: depositKey });
  expect(created.status === 201 && created.body.status === "pending" && created.body.checkoutUrl, `a new deposit: got ${created.status} ${JSON.stringify(created.body)}`);
  const deposit = created.body;
  say("deposit", `201 pending, pay at ${deposit.checkoutUrl}`);
  const repeat = await call("POST", "/v1/deposits", { body: { amount: 2500 }, key: depositKey });
  const reused = await call("POST", "/v1/deposits", { body: { amount: 2501 }, key: depositKey });
  expect(repeat.status === 200 && repeat.body.id === deposit.id, "the same key and body answer the same deposit");
  expect(reused.status === 422, "the same key with another body is a 422");
  say("deposit", "same key and body: 200 and the same deposit; another body: 422");

  await writeFile(FLAGS_FILE, flagsPaused());
  const refused = await newDeposit(503);
  expect(refused.body.code === "deposits_paused", `a paused deposit: got ${JSON.stringify(refused.body)}`);
  say("flag", `deposits off for this organization in ${FLAGS_FILE}, no restart: 503 deposits_paused after ${refused.ms} ms`);

  const page = await (await fetch(deposit.checkoutUrl)).text();
  const payPath = [...page.matchAll(/<form[^>]*action="([^"]+)"/g)].map((match) => match[1].replaceAll("&amp;", "&")).find((action) => action.endsWith("/pay"));
  expect(payPath, "the payment page has a pay button");
  const pay = await fetch(new URL(payPath, deposit.checkoutUrl), { method: "POST", redirect: "manual" });
  say("buyer", `pressed pay: ${pay.status}, back to ${pay.headers.get("location")}`);
  const succeeded = await until("the deposit succeeding", () => statusOf("deposits", deposit.id, "succeeded"));
  say("deposit", `succeeded at ${succeeded.completedAt}, although new ones are off`);
  await writeFile(FLAGS_FILE, flagsBefore);
  say("flag", `deposits on again: 201 after ${(await newDeposit(201)).ms} ms`);
  const depositEvent = await until("DepositSucceeded on PAYMENTS", () => published("DepositSucceeded"));
  say("events", `${depositEvent.type} ${JSON.stringify(depositEvent.data)}`);
  expect((await call("GET", `/v1/deposits/${deposit.id}`, { userId: "someone-else" })).status === 404, "another user does not see the deposit");
  say("deposit", "another user gets 404 for it");

  const first = await call("POST", "/v1/withdrawals", { body: { amount: 1000 }, key: `e2e-withdrawal-1-${TENANT}` });
  expect(first.status === 202, `a withdrawal: got ${first.status} ${JSON.stringify(first.body)}`);
  say("withdrawal 1", `202 ${first.body.status}`);
  await until("the payout", () => statusOf("withdrawals", first.body.id, "paid_out"));
  const paidEvent = await until("WithdrawalSucceeded on PAYMENTS", () => published("WithdrawalSucceeded"));
  say("withdrawal 1", `paid out; ${paidEvent.type}`);

  await writeFile(RUNTIME_FILE, `${JSON.stringify({ FORCE_PAYOUT_FAILURE: "true" }, null, 2)}\n`);
  say("runtime key", `FORCE_PAYOUT_FAILURE on in ${RUNTIME_FILE}, no restart`);
  // payments reads the file again within its poll time (2 s in compose.yaml).
  await sleep(3000);
  const second = await call("POST", "/v1/withdrawals", { body: { amount: 700 }, key: `e2e-withdrawal-2-${TENANT}` });
  expect(second.status === 202, `a withdrawal with the flag on: got ${second.status} ${JSON.stringify(second.body)}`);
  const failed = await until("the forced failure", () => statusOf("withdrawals", second.body.id, "failed"));
  expect(failed.reason === "forced", `the reason is forced, not ${failed.reason}`);
  const failedEvent = await until("WithdrawalFailed on PAYMENTS", () => published("WithdrawalFailed"));
  say("withdrawal 2", `failed (forced); ${failedEvent.type} asks trading for a refund`);

  await publish(`chance.trading.WithdrawalRefunded.${TENANT}`, "si.chance.trading.WithdrawalRefunded.v1", { withdrawalId: second.body.id, userId: TRADER, amount: 700 });
  say("trading", "WithdrawalRefunded");
  await until("the refund", () => statusOf("withdrawals", second.body.id, "refunded"));
  say("withdrawal 2", "refunded: the saga is over");
  say("result", "END TO END OK");
} catch (error) {
  process.exitCode = 1;
  console.error(`${new Date().toISOString()}  FAILED       ${error instanceof StepFailed ? error.message : error}`);
} finally {
  await writeFile(RUNTIME_FILE, `${JSON.stringify({ FORCE_PAYOUT_FAILURE: "false" }, null, 2)}\n`).catch(() => undefined);
  await writeFile(FLAGS_FILE, flagsBefore).catch(() => undefined);
  await broker.drain().catch(() => undefined);
  identity.close();
}
