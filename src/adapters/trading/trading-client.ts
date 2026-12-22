import type { DebitOutcome, DebitRequest, Trading } from "../../usecases/ports.js";
import { StaleToken, UnexpectedStatus, describeFailure, isObject, parseJson, refusedAtOnce, resiliencePolicy, unexpectedStatus } from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";
import type { TokenSource } from "../keycloak/client-credentials-token.js";

export interface TradingClientSettings extends ResilienceSettings {
  /** e.g. http://trading:8081 */
  baseUrl: string;
  tokens: TokenSource;
}

/**
 * Trading's REST debit, POST /v1/internal/debits, with the service token of the client "payments" and the withdrawal id
 * as Idempotency-Key, the same on every attempt. Retries with backoff happen inside one call; whatever is left becomes an
 * outcome, never an exception, and only "debited" and "insufficient" are final.
 */
export class TradingClient implements Trading {
  private readonly url: string;
  private readonly http: typeof fetch;
  private readonly policy;

  constructor(private readonly settings: TradingClientSettings) {
    this.url = `${settings.baseUrl.replace(/\/+$/, "")}/v1/internal/debits`;
    this.http = settings.fetch ?? fetch;
    this.policy = resiliencePolicy(settings);
  }

  async debit(request: DebitRequest): Promise<DebitOutcome> {
    const { withdrawalId, tenantId, userId, amount, correlationId } = request;
    const body = JSON.stringify({ withdrawalId, tenantId, userId, amount });
    // A circuit that opens between two attempts refuses the next one, but the first may have reached trading.
    let attempted = false;
    let tokenRenewed = false;
    try {
      return await this.policy.execute(async ({ signal }): Promise<DebitOutcome> => {
        attempted = true;
        const token = await this.settings.tokens.token();
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
          "idempotency-key": withdrawalId,
        };
        if (correlationId !== undefined) headers["x-correlation-id"] = correlationId;
        const response = await this.http(this.url, { method: "POST", headers, body, signal });
        if (response.status === 401 && !tokenRenewed) {
          tokenRenewed = true;
          this.settings.tokens.forget();
          await response.body?.cancel();
          throw new StaleToken();
        }
        if (response.status === 409) {
          await response.body?.cancel();
          return { kind: "insufficient" };
        }
        if (!response.ok) throw await unexpectedStatus(response);
        const answer = parseJson(await response.text());
        if (isObject(answer) && answer["status"] === "debited") return { kind: "debited" };
        return { kind: "unknown", reason: "trading's answer is no debit result" };
      });
    } catch (error) {
      if (refusedAtOnce(error) && !attempted) return { kind: "not_sent", reason: describeFailure(error) };
      const status = error instanceof UnexpectedStatus ? `trading answered ${error.status}${error.code === null ? "" : ` ${error.code}`}: ` : "";
      return { kind: "unknown", reason: `${status}${describeFailure(error)}`.slice(0, 300) };
    }
  }
}
