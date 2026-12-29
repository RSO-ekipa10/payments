import { constants, createServer as createHttp2Server } from "node:http2";
import { status } from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClientCredentialsToken } from "../../src/adapters/keycloak/client-credentials-token.js";
import type { TokenSource } from "../../src/adapters/keycloak/client-credentials-token.js";
import { TradingGrpcClient } from "../../src/adapters/trading/trading-grpc-client.js";
import type { TradingGrpcClientSettings } from "../../src/adapters/trading/trading-grpc-client.js";
import { eventually } from "../support/eventually.js";
import { GrpcTrading, problem } from "../support/grpc-trading.js";
import { TENANT_A } from "../support/harness.js";
import { listen } from "../support/ports.js";
import { StubServer } from "../support/stub-server.js";
import { Wire } from "../support/wire.js";

const withdrawal = (n: number) => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;
const debit = { withdrawalId: withdrawal(1), tenantId: TENANT_A, userId: "user-1", amount: 300 };
const another = { ...debit, withdrawalId: withdrawal(2) };
const QUICK = { timeoutMs: 5000, attempts: 3, retryInitialMs: 1, retryMaxMs: 5 };
const fixedToken: TokenSource = { token: () => Promise.resolve("svc"), forget: () => undefined };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A client that is closed after the test. */
function clientOf(address: string, settings: Partial<TradingGrpcClientSettings> = {}): TradingGrpcClient {
  const client = new TradingGrpcClient({ address, tokens: fixedToken, ...settings });
  cleanups.push(() => client.close());
  return client;
}

describe("TradingGrpcClient", () => {
  let server: GrpcTrading;
  beforeEach(async () => {
    server = new GrpcTrading();
    await server.start();
    cleanups.push(() => server.stop());
  });

  const trading = (settings: Partial<TradingGrpcClientSettings> = {}) => clientOf(`127.0.0.1:${server.port}`, { ...QUICK, ...settings });

  it("debits with the service token, the correlation id, the proto's fields and the time limit of an attempt", async () => {
    expect(await trading({ timeoutMs: 1500 }).debit({ ...debit, correlationId: "corr-7" })).toEqual({ kind: "debited" });

    const [call] = server.received;
    expect(call?.message).toEqual({ withdrawal_id: debit.withdrawalId, tenant_id: TENANT_A, user_id: "user-1", amount: 300 });
    expect(call?.metadata("authorization")).toBe("Bearer svc");
    expect(call?.metadata("x-correlation-id")).toBe("corr-7");
    expect(call?.deadlineInMs).toBeGreaterThan(0);
    expect(call?.deadlineInMs).toBeLessThanOrEqual(1500);
    expect(server.credits).toBe(700);
  });

  it("gets debited again for a repeat, which takes nothing more", async () => {
    const client = trading();
    await client.debit(debit);
    expect(await client.debit(debit)).toEqual({ kind: "debited" });
    expect(server.credits).toBe(700);
    expect(server.received[1]?.metadata("x-correlation-id")).toBeUndefined();
  });

  it("is insufficient, at once, only when trading itself says that the credits are too few", async () => {
    server.credits = 299;
    expect(await trading().debit(debit)).toEqual({ kind: "insufficient" });
    expect(server.received).toHaveLength(1);

    server.answers = [{ code: status.FAILED_PRECONDITION, details: "no code" }, problem(status.FAILED_PRECONDITION, "something_else"), problem(status.UNKNOWN, "insufficient_credits")];
    for (const reason of ["FAILED_PRECONDITION: no code", "FAILED_PRECONDITION something_else", "UNKNOWN insufficient_credits"]) {
      expect(await trading({ attempts: 1 }).debit(debit)).toEqual({ kind: "unknown", reason: expect.stringContaining(reason) });
    }
  });

  it.each([0, -300, 10.5, 1_000_001, 4_294_967_396, Number.NaN, "300" as unknown as number])("sends nothing for the amount %s, which the message would change", async (amount) => {
    expect(await trading().debit({ ...debit, amount })).toMatchObject({ kind: "not_sent", reason: expect.stringContaining("amount") });
    expect(server.received).toEqual([]);
  });

  it("takes only the answer to its own debit for one", async () => {
    const reply = { withdrawal_id: debit.withdrawalId, status: "DEBIT_STATUS_DEBITED", amount: 300 };
    server.answers = [{ ...reply, status: "DEBIT_STATUS_UNSPECIFIED" }, { ...reply, amount: 299 }, { ...reply, withdrawal_id: another.withdrawalId }, {}].map((sent) => ({ reply: sent }));
    for (let n = 0; n < 4; n += 1) expect(await trading().debit(debit)).toEqual({ kind: "unknown", reason: "trading's answer is no debit result" });
    expect(server.received).toHaveLength(4);

    // Trading answers in lower case, however the id was sent.
    expect(await trading().debit({ ...debit, withdrawalId: "018F3C1E-7A00-7000-8000-0000000000AF" })).toEqual({ kind: "debited" });
  });

  describe("attempts", () => {
    it.each(["UNAVAILABLE", "DEADLINE_EXCEEDED", "CANCELLED", "RESOURCE_EXHAUSTED", "INTERNAL", "UNKNOWN"] as const)("follow a %s with the same debit", async (code) => {
      server.answers = [{ code: status[code] }];
      expect(await trading().debit(debit)).toEqual({ kind: "debited" });
      expect(server.received.map(({ message }) => message)).toEqual([server.received[0]?.message, server.received[0]?.message]);
      expect(server.credits).toBe(700);
    });

    it.each([
      ["INVALID_ARGUMENT", "validation_failed"],
      ["ALREADY_EXISTS", "idempotency_key_reused"],
      ["PERMISSION_DENIED", "forbidden"],
    ] as const)("end with %s, which needs a fix and decides nothing", async (code, name) => {
      server.answers = [problem(status[code], name)];
      expect(await trading().debit(debit)).toEqual({ kind: "unknown", reason: `UnexpectedGrpcStatus: ${code} ${name}: about ${name}` });
      expect(server.received).toHaveLength(1);
    });

    it("come from the policy alone: the library adds none, not even for a call the server never looked at", async () => {
      let streams = 0;
      const refusing = createHttp2Server();
      refusing.on("stream", (stream) => {
        streams += 1;
        stream.on("error", () => undefined);
        stream.close(constants.NGHTTP2_REFUSED_STREAM);
      });
      const port = await listen(refusing);
      cleanups.push(() => refusing.close());

      expect(await clientOf(`127.0.0.1:${port}`, QUICK).debit(debit)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("UNAVAILABLE") });
      expect(streams).toBe(3);
    });

    it("wait as long as the trailing retry-after asks, and none follows when that is past the budget", async () => {
      server.answers = [problem(status.UNAVAILABLE, "concurrent_update", { "retry-after": "1" })];
      const began = performance.now();
      expect(await trading().debit(debit)).toEqual({ kind: "debited" });
      expect(performance.now() - began).toBeGreaterThan(950);

      server.answers = [problem(status.UNAVAILABLE, "concurrent_update", { "retry-after": "7" })];
      expect(await trading().debit(another)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("UNAVAILABLE concurrent_update") });
      expect(server.received).toHaveLength(3);
    });

    it("do not debit again what was debited before the connection broke", async () => {
      const wire = new Wire(() => server.port);
      await wire.start();
      cleanups.push(() => wire.stop());
      server.beforeAnswer = () => {
        server.beforeAnswer = () => undefined;
        wire.cut();
      };
      // Enough attempts to outlast the library's pause before it connects again.
      expect(await clientOf(`127.0.0.1:${wire.port}`, { attempts: 10, retryInitialMs: 50 }).debit(debit)).toEqual({ kind: "debited" });
      expect(server.received.map(({ message }) => message.withdrawal_id)).toEqual([debit.withdrawalId, debit.withdrawalId]);
      expect(server.credits).toBe(700);
    });

    it("end with the time limit, and trading hears that nobody waits any more", async () => {
      server.silent = true;
      expect((await trading({ timeoutMs: 200, attempts: 1 }).debit(debit)).kind).toBe("unknown");
      await eventually(() => server.received[0]?.cancelled === true);
    });
  });

  describe("the service token", () => {
    it("is fetched anew once when trading refuses the cached one, and a second refusal stays unknown", async () => {
      const keycloak = new StubServer();
      await keycloak.start();
      cleanups.push(() => keycloak.stop());
      let issued = 0;
      keycloak.answer(() => ({ status: 200, json: { access_token: `svc-${++issued}`, expires_in: 300 } }));
      const tokens = new ClientCredentialsToken({ tokenUrl: keycloak.url, clientId: "payments", clientSecret: "only-in-tests" });
      const refused = problem(status.UNAUTHENTICATED, "unauthorized");
      const used = () => server.received.map(({ metadata }) => metadata("authorization"));

      server.answers = [refused];
      expect(await trading({ tokens }).debit(debit)).toEqual({ kind: "debited" });
      expect(used()).toEqual(["Bearer svc-1", "Bearer svc-2"]);

      server.answers = [refused, refused, refused];
      expect(await trading({ tokens }).debit(another)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("UNAUTHENTICATED unauthorized") });
      expect(used().slice(2)).toEqual(["Bearer svc-2", "Bearer svc-3"]);
    });

    it("does not count toward the circuit when it is refused", async () => {
      server.answers = [problem(status.UNAUTHENTICATED, "unauthorized")];
      const strict = trading({ breakerAfter: 1, breakerOpenMs: 60_000 });
      expect(await strict.debit(debit)).toEqual({ kind: "debited" });
      expect(await strict.debit(another)).toEqual({ kind: "debited" });
    });
  });

  it("sends nothing over the limit of calls at the same time, or while the circuit is open", async () => {
    server.silent = true;
    const narrow = trading({ maxConcurrent: 1, timeoutMs: 500, attempts: 1, breakerAfter: 1, breakerOpenMs: 60_000 });
    const slow = narrow.debit(debit);
    expect(await narrow.debit(another)).toEqual({ kind: "not_sent", reason: "too many calls of this organization at the same time" });
    expect(await narrow.debit({ ...another, tenantId: "another" })).toEqual({ kind: "not_sent", reason: "too many calls at the same time" });
    expect((await slow).kind).toBe("unknown");
    expect(await narrow.debit(another)).toEqual({ kind: "not_sent", reason: "circuit open" });
    expect(server.received).toHaveLength(1);
  });

  it("goes on for the others while trading has lost the data of one organization", async () => {
    server.answers = Array.from({ length: 3 }, () => problem(status.UNAVAILABLE, "tenant_not_ready"));
    const strict = trading({ breakerAfter: 1, breakerOpenMs: 60_000 });
    expect(await strict.debit(debit)).toMatchObject({ kind: "unknown", reason: expect.stringContaining("tenant_not_ready") });
    expect(server.received).toHaveLength(3);
    expect(await strict.debit({ ...another, tenantId: "another" })).toEqual({ kind: "debited" });
  });

  it("is unknown when the circuit opens between attempts of one call: a debit had left", async () => {
    server.answers = Array.from({ length: 3 }, () => ({ code: status.UNAVAILABLE }));
    expect((await trading({ breakerAfter: 2, breakerOpenMs: 60_000 }).debit(debit)).kind).toBe("unknown");
    expect(server.received).toHaveLength(2);
  });

  it("closes its connection once the debit under way has its answer, and debits nothing afterwards", async () => {
    const wire = new Wire(() => server.port);
    await wire.start();
    cleanups.push(() => wire.stop());
    const client = clientOf(`127.0.0.1:${wire.port}`, QUICK);
    let answer = (): void => undefined;
    server.beforeAnswer = () => new Promise((resolve) => (answer = resolve));
    const underWay = client.debit(debit);
    await eventually(() => server.received.length === 1);

    client.close();
    answer();
    expect(await underWay).toEqual({ kind: "debited" });
    await eventually(() => wire.open === 0);
    expect((await client.debit(another)).kind).toBe("unknown");
    expect(server.received).toHaveLength(1);
  });
});
