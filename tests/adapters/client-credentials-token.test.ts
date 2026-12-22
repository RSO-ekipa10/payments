import { BrokenCircuitError } from "cockatiel";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ClientCredentialsToken } from "../../src/adapters/keycloak/client-credentials-token.js";
import { StubServer } from "../support/stub-server.js";

const PATH = "/realms/chance/protocol/openid-connect/token";

describe("ClientCredentialsToken", () => {
  const keycloak = new StubServer();
  let nowMs = 0;
  let lifetimeS: number | undefined = 300;
  beforeAll(() => keycloak.start());
  afterAll(() => keycloak.stop());
  beforeEach(() => {
    nowMs = 1_700_000_000_000;
    lifetimeS = 300;
    keycloak.answer((_request, index) => ({ status: 200, json: { access_token: `token-${index + 1}`, expires_in: lifetimeS, token_type: "Bearer" } }));
  });

  const source = (timeoutMs?: number) =>
    new ClientCredentialsToken({ tokenUrl: `${keycloak.url}${PATH}`, clientId: "payments", clientSecret: "only-in-tests", nowMs: () => nowMs, ...(timeoutMs ? { timeoutMs } : {}) });

  it("asks the token endpoint for client credentials as a form", async () => {
    expect(await source().token()).toBe("token-1");

    const [request] = keycloak.received;
    expect(request).toMatchObject({ method: "POST", path: PATH });
    expect(request?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(request?.body))).toEqual({ grant_type: "client_credentials", client_id: "payments", client_secret: "only-in-tests" });
  });

  it("keeps the token until 30 seconds before it runs out", async () => {
    const tokens = source();
    await tokens.token();

    nowMs += 269_999;
    expect(await tokens.token()).toBe("token-1");
    nowMs += 1;
    expect(await tokens.token()).toBe("token-2");
  });

  it("sends one request for callers who ask together, and a new one once the token is forgotten", async () => {
    const tokens = source();
    expect(await Promise.all([tokens.token(), tokens.token(), tokens.token()])).toEqual(["token-1", "token-1", "token-1"]);
    expect(keycloak.received).toHaveLength(1);

    tokens.forget();

    expect(await tokens.token()).toBe("token-2");
  });

  it("takes a token without a lifetime as one that lives a minute", async () => {
    lifetimeS = undefined;
    const tokens = source();
    await tokens.token();
    nowMs += 30_000;
    await tokens.token();
    expect(keycloak.received).toHaveLength(2);
  });

  it("throws the status of a refusal, and an answer without a token", async () => {
    keycloak.answer({ status: 401, json: { error: "invalid_client" } });
    await expect(source().token()).rejects.toMatchObject({ name: "UnexpectedStatus", status: 401 });

    keycloak.answer({ status: 200, json: { token_type: "Bearer" } });
    await expect(source().token()).rejects.toThrow("no access_token");
  });

  it("gives up on a token endpoint that does not answer, and asks again next time", async () => {
    keycloak.answer(() => null);
    const tokens = source(1000);
    await expect(tokens.token()).rejects.toMatchObject({ name: "TimeoutError" });

    keycloak.answer({ status: 200, json: { access_token: "late", expires_in: 300 } });
    expect(await tokens.token()).toBe("late");
  });

  it("asks a failing Keycloak no more once its circuit is open, however many tokens came from the cache before", async () => {
    const tokens = new ClientCredentialsToken({ tokenUrl: `${keycloak.url}${PATH}`, clientId: "payments", clientSecret: "only-in-tests", nowMs: () => nowMs, breakerOpenMs: 60_000 });
    for (let n = 0; n < 30; n += 1) await tokens.token();
    keycloak.answer({ status: 503, headers: { "retry-after": "4" } });
    nowMs += 300_000;

    for (let n = 0; n < 4; n += 1) await expect(tokens.token()).rejects.toMatchObject({ status: 503, retryAfterMs: 4000 });
    await expect(tokens.token()).rejects.toBeInstanceOf(BrokenCircuitError);
    expect(keycloak.received).toHaveLength(4);
  });
});
