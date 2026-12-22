import { UnexpectedStatus, circuitPolicy, isObject, parseJson, retryAfterMs } from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";

/** A service token for payments' own calls; the trading client takes any source that has these two. */
export interface TokenSource {
  token(): Promise<string>;
  /** Forgets the cached token, which was refused. */
  forget(): void;
}

export interface ClientCredentialsSettings extends Pick<ResilienceSettings, "breakerAfter" | "breakerOpenMs"> {
  /** The realm's token endpoint, e.g. http://identity:8080/realms/chance/protocol/openid-connect/token. */
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  /** One token request. Default 3000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  nowMs?: () => number;
}

// A token is renewed this long before it expires, so none runs out on the way to trading.
const RENEW_BEFORE_MS = 30_000;
// Keycloak always says how long a token lives; without that, it counts as short-lived.
const ASSUMED_LIFETIME_S = 60;

/**
 * The client-credentials token of the Keycloak client "payments", cached until shortly before it expires. Callers who
 * ask at the same time share one request, which has a timeout of its own: one caller giving up never fails the others.
 * The circuit counts requests only: tokens from the cache would pass for successes and keep it closed when Keycloak
 * fails. A failure is thrown as it is (the network's error, UnexpectedStatus, an open circuit); the caller's policy
 * decides about retries.
 */
export class ClientCredentialsToken implements TokenSource {
  private readonly http: typeof fetch;
  private readonly nowMs: () => number;
  private readonly circuit;
  private cached: { value: string; renewAtMs: number } | null = null;
  private pending: Promise<string> | null = null;

  constructor(private readonly settings: ClientCredentialsSettings) {
    this.http = settings.fetch ?? fetch;
    this.nowMs = settings.nowMs ?? Date.now;
    this.circuit = circuitPolicy(settings);
  }

  token(): Promise<string> {
    if (this.cached !== null && this.nowMs() < this.cached.renewAtMs) return Promise.resolve(this.cached.value);
    this.pending ??= this.circuit.execute(() => this.request()).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  forget(): void {
    this.cached = null;
  }

  private async request(): Promise<string> {
    const { tokenUrl, clientId, clientSecret, timeoutMs = 3000 } = this.settings;
    const response = await this.http(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new UnexpectedStatus(response.status, null, "from the token endpoint", retryAfterMs(response.headers));
    }
    const body = parseJson(await response.text());
    if (!isObject(body) || typeof body["access_token"] !== "string" || body["access_token"] === "") {
      throw new Error("The token endpoint's answer has no access_token");
    }
    const lifetimeS = typeof body["expires_in"] === "number" ? body["expires_in"] : ASSUMED_LIFETIME_S;
    this.cached = { value: body["access_token"], renewAtMs: this.nowMs() + lifetimeS * 1000 - RENEW_BEFORE_MS };
    return this.cached.value;
  }
}
