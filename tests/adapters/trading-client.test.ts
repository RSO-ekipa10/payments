import { BrokenCircuitError } from "cockatiel";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UnexpectedStatus } from "../../src/adapters/http/resilience.js";
import { ClientCredentialsToken } from "../../src/adapters/keycloak/client-credentials-token.js";
import type { TokenSource } from "../../src/adapters/keycloak/client-credentials-token.js";
import { TradingClient } from "../../src/adapters/trading/trading-client.js";
import type { TradingClientSettings } from "../../src/adapters/trading/trading-client.js";
import { TENANT_A } from "../support/harness.js";
import { StubServer, refusingUrl } from "../support/stub-server.js";
import type { Received, Reply } from "../support/stub-server.js";

const WITHDRAWAL_ID = "018f3c1e-7a00-7000-8000-00000000w001";
const OTHER_WITHDRAWAL_ID = "018f3c1e-7a00-7000-8000-00000000w002";
const QUICK = { timeoutMs: 5000, attempts: 3, retryInitialMs: 1, retryMaxMs: 5 };
const debit = { withdrawalId: WITHDRAWAL_ID, tenantId: TENANT_A, userId: "user-1", amount: 300 };

const isToken = (request: Received) => request.path.endsWith("/openid-connect/token");
const isDebit = (request: Received) => request.path === "/v1/internal/debits";

/** Trading and its Keycloak on one stub: the token endpoint, and an idempotent debit as the contract has it. */
describe("TradingClient", () => {
  const server = new StubServer();
  let credits = 1000;
  let debited = new Set<string>();
  let tokensIssued = 0;
  /** Answers the debit gets before trading itself does, in order. */
  let debitReplies: (Reply | null)[] = [];
  beforeAll(() => server.start());
  afterAll(() => server.stop());
  beforeEach(() => {
    credits = 1000;
    debited = new Set();
    tokensIssued = 0;
    debitReplies = [];
    server.answer((request) => {
      if (isToken(request)) return { status: 200, json: { access_token: `svc-${++tokensIssued}`, expires_in: 300 } };
      if (debitReplies.length > 0) return debitReplies.shift() ?? null;
      const body = JSON.parse(request.body) as { withdrawalId: string; amount: number };
      if (!debited.has(body.withdrawalId)) {
        if (credits < body.amount) return { status: 409, json: { code: "insufficient_credits" } };
        credits -= body.amount;
        debited.add(body.withdrawalId);
      }
      return { status: 200, json: { withdrawalId: body.withdrawalId, status: "debited" } };
    });
  });

  const tokens = () => new ClientCredentialsToken({ tokenUrl: `${server.url}/realms/chance/protocol/openid-connect/token`, clientId: "payments", clientSecret: "only-in-tests" });
  const trading = (settings: Partial<TradingClientSettings> = {}) => new TradingClient({ baseUrl: server.url, tokens: tokens(), ...QUICK, ...settings });
  const debitCalls = () => server.received.filter(isDebit);

  it("debits with the service token, the withdrawal id as Idempotency-Key and the body of the contract", async () => {
    expect(await trading().debit({ ...debit, correlationId: "corr-7" })).toEqual({ kind: "debited" });

    const [call] = debitCalls();
    expect(call?.headers).toMatchObject({ authorization: "Bearer svc-1", "idempotency-key": WITHDRAWAL_ID, "x-correlation-id": "corr-7", "content-type": "application/json" });
    expect(JSON.parse(call?.body ?? "null")).toEqual({ withdrawalId: WITHDRAWAL_ID, tenantId: TENANT_A, userId: "user-1", amount: 300 });
    expect(credits).toBe(700);
  });

  it("gets debited again for a repeat, which takes nothing more and reuses the token", async () => {
    const client = trading();
    await client.debit(debit);

    expect(await client.debit(debit)).toEqual({ kind: "debited" });
    expect(credits).toBe(700);
    expect(tokensIssued).toBe(1);
    expect(debitCalls()[1]?.headers["x-correlation-id"]).toBeUndefined();
  });

  it("takes 409 as insufficient at once, without another attempt", async () => {
    credits = 299;
    expect(await trading().debit(debit)).toEqual({ kind: "insufficient" });
    expect(debitCalls()).toHaveLength(1);
  });

  it("fetches a new token once when trading refuses the cached one, and a second refusal stays unknown", async () => {
    debitReplies = [{ status: 401, json: { code: "invalid_token" } }];
    expect(await trading().debit(debit)).toEqual({ kind: "debited" });
    expect(tokensIssued).toBe(2);
    expect(debitCalls().map((call) => call.headers["authorization"])).toEqual(["Bearer svc-1", "Bearer svc-2"]);

    debitReplies = [401, 401, 401].map((status) => ({ status, json: { code: "invalid_token" } }));
    expect(await trading().debit({ ...debit, withdrawalId: OTHER_WITHDRAWAL_ID })).toMatchObject({ kind: "unknown", reason: expect.stringContaining("401") });
  });

  it("does not count a refused cached token toward the circuit", async () => {
    debitReplies = [{ status: 401, json: { code: "invalid_token" } }];
    const strict = trading({ breakerAfter: 1, breakerOpenMs: 60_000 });
    expect(await strict.debit(debit)).toEqual({ kind: "debited" });
    expect(await strict.debit({ ...debit, withdrawalId: OTHER_WITHDRAWAL_ID })).toEqual({ kind: "debited" });
  });

  it("tries a 5xx again, and is unknown with the status once every attempt failed", async () => {
    debitReplies = [{ status: 500, json: { code: "boom" } }];
    expect(await trading().debit(debit)).toEqual({ kind: "debited" });

    debitReplies = [503, 503, 503].map((status) => ({ status, json: { code: "unavailable" }, headers: { "retry-after": "10" } }));
    expect(await trading().debit({ ...debit, withdrawalId: OTHER_WITHDRAWAL_ID })).toMatchObject({ kind: "unknown", reason: expect.stringContaining("trading answered 503 unavailable") });
  });

  it.each([400, 403, 422])("is unknown for a %i, without another attempt: one side needs a fix, nothing was debited", async (status) => {
    debitReplies = [{ status, json: { code: "refused" } }];
    expect(await trading().debit(debit)).toMatchObject({ kind: "unknown", reason: expect.stringContaining(String(status)) });
    expect(debitCalls()).toHaveLength(1);
  });

  it("is unknown for no answer in time, a refused connection, no token, and an answer that is no debit result", async () => {
    debitReplies = [null];
    expect((await trading({ timeoutMs: 50, attempts: 1 }).debit(debit)).kind).toBe("unknown");

    const fixedToken: TokenSource = { token: () => Promise.resolve("t"), forget: () => undefined };
    expect((await new TradingClient({ baseUrl: await refusingUrl(), tokens: fixedToken, ...QUICK }).debit(debit)).kind).toBe("unknown");

    const noTokens: TokenSource = { token: () => Promise.reject(new Error("the token endpoint is down")), forget: () => undefined };
    expect(await trading({ tokens: noTokens }).debit(debit)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("token endpoint") });

    debitReplies = [{ status: 200, json: { withdrawalId: WITHDRAWAL_ID, status: "pending" } }];
    expect(await trading().debit(debit)).toEqual({ kind: "unknown", reason: "trading's answer is no debit result" });
  });

  it("sends the same withdrawal id and body on every attempt, so a debit whose answer got lost is not made twice", async () => {
    // Trading makes the first debit, but the connection breaks before its answer is here.
    let lost = false;
    const http: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (lost) return response;
      lost = true;
      throw new TypeError("terminated");
    };
    expect(await trading({ fetch: http }).debit(debit)).toEqual({ kind: "debited" });

    expect(debitCalls()).toHaveLength(2);
    expect(new Set(debitCalls().map((call) => call.headers["idempotency-key"]))).toEqual(new Set([WITHDRAWAL_ID]));
    expect(new Set(debitCalls().map((call) => call.body))).toHaveLength(1);
    expect(credits).toBe(700);
  });

  it("refuses a debit over the limit of calls at the same time, sending nothing", async () => {
    debitReplies = [null];
    const narrow = trading({ maxConcurrent: 1, timeoutMs: 1000, attempts: 1 });
    const slow = narrow.debit(debit);

    const other = { ...debit, withdrawalId: OTHER_WITHDRAWAL_ID };
    expect(await narrow.debit(other)).toEqual({ kind: "not_sent", reason: "too many calls of this organization at the same time" });
    expect(await narrow.debit({ ...other, tenantId: "another" })).toEqual({ kind: "not_sent", reason: "too many calls at the same time" });
    expect((await slow).kind).toBe("unknown");
    expect(debitCalls().map((call) => call.headers["idempotency-key"])).toEqual([WITHDRAWAL_ID]);
    expect(await narrow.debit({ ...debit, withdrawalId: OTHER_WITHDRAWAL_ID })).toEqual({ kind: "debited" });
  });

  it("says not_sent and sends nothing while the circuit is open", async () => {
    debitReplies = [500, 500].map((status) => ({ status, json: {} }));
    const fragile = trading({ attempts: 1, breakerAfter: 2, breakerOpenMs: 60_000 });
    await fragile.debit(debit);
    await fragile.debit(debit);
    const sent = server.received.length;

    expect(await fragile.debit(debit)).toEqual({ kind: "not_sent", reason: "circuit open" });
    expect(server.received).toHaveLength(sent);
  });

  it("goes on for the others while trading has lost the data of one organization", async () => {
    debitReplies = Array.from({ length: 6 }, () => ({ status: 503, json: { code: "tenant_not_ready" } }));
    const strict = trading({ breakerAfter: 1, breakerOpenMs: 60_000 });
    expect(await strict.debit(debit)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("tenant_not_ready") });
    expect((await strict.debit(debit)).kind).toBe("unknown");
    expect(debitCalls()).toHaveLength(6);
    expect(await strict.debit({ ...debit, withdrawalId: OTHER_WITHDRAWAL_ID, tenantId: "another" })).toEqual({ kind: "debited" });
  });

  it("is unknown when the circuit opens between attempts of one call: a request had left", async () => {
    debitReplies = [500, 500, 500].map((status) => ({ status, json: {} }));
    expect((await trading({ attempts: 3, breakerAfter: 2, breakerOpenMs: 60_000 }).debit(debit)).kind).toBe("unknown");
    expect(debitCalls()).toHaveLength(2);
  });

  describe("without a service token", () => {
    /** A token source that fails like this until it is `up`. */
    function tokensFailing(error: Error) {
      const source = { up: false, asked: 0, token: () => ((source.asked += 1), source.up ? Promise.resolve("svc") : Promise.reject(error)), forget: () => undefined };
      return source;
    }

    it("tries again for a token within one debit, and never counts Keycloak's failures toward trading's circuit", async () => {
      const source = tokensFailing(new UnexpectedStatus(503, null, "from the token endpoint"));
      const client = trading({ tokens: source, breakerAfter: 1, breakerOpenMs: 60_000 });
      expect(await client.debit(debit)).toEqual({ kind: "unknown", reason: "no service token: UnexpectedStatus: HTTP 503: from the token endpoint" });
      expect(source.asked).toBe(3);
      expect(server.received).toEqual([]);

      source.up = true;
      expect(await client.debit(debit)).toEqual({ kind: "debited" });
    });

    it("does not take the time a token needs from trading's own timeout", async () => {
      const slow: TokenSource = { token: () => new Promise((resolve) => setTimeout(() => resolve("svc"), 1100)), forget: () => undefined };
      expect(await trading({ tokens: slow, timeoutMs: 1000, attempts: 1 }).debit(debit)).toEqual({ kind: "debited" });
    });

    it("does not repeat a refusal of the client itself, which needs a fix", async () => {
      const source = tokensFailing(new UnexpectedStatus(401, null, "from the token endpoint"));
      expect((await trading({ tokens: source }).debit(debit)).kind).toBe("unknown");
      expect(source.asked).toBe(1);
    });

    it("says not_sent at once while Keycloak's circuit is open", async () => {
      const source = tokensFailing(new BrokenCircuitError());
      expect(await trading({ tokens: source }).debit(debit)).toEqual({ kind: "not_sent", reason: "no service token: circuit open" });
      expect(source.asked).toBe(1);
      expect(server.received).toEqual([]);
    });
  });
});
