import { wrap } from "cockatiel";
import type { DebitOutcome, DebitRequest, Trading } from "../../usecases/ports.js";
import {
  StaleToken,
  UnexpectedStatus,
  attemptTimeout,
  circuitPolicy,
  concurrencyLimit,
  describeFailure,
  isObject,
  mayPassSoon,
  parseJson,
  refusedAtOnce,
  retryPolicy,
  unexpectedStatus,
} from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";
import type { TokenSource } from "../keycloak/client-credentials-token.js";

export interface TradingClientSettings extends ResilienceSettings {
  /** e.g. http://trading:8081 */
  baseUrl: string;
  tokens: TokenSource;
}

/** The service token could not be had, so this attempt did not reach trading. The cause says why. */
class NoServiceToken extends Error {
  constructor(cause: unknown) {
    super("No service token for trading", { cause });
    this.name = "NoServiceToken";
  }
}

const rootOf = (error: unknown): unknown => (error instanceof NoServiceToken ? error.cause : error);

function reasonOf(error: unknown): string {
  if (error instanceof NoServiceToken) return `no service token: ${describeFailure(error.cause)}`.slice(0, 300);
  const status = error instanceof UnexpectedStatus ? `trading answered ${error.status}${error.code === null ? "" : ` ${error.code}`}: ` : "";
  return `${status}${describeFailure(error)}`.slice(0, 300);
}

/**
 * Trading's REST debit, POST /v1/internal/debits, with the service token of the client "payments" and the withdrawal id
 * as Idempotency-Key, the same on every attempt. An attempt first gets the token, then asks trading. Only the second part
 * runs under trading's circuit and timeout: a slow or failing Keycloak says nothing about trading, and has a circuit and
 * a timeout of its own (client-credentials-token.ts). Whatever is left after the retries becomes an outcome, never an
 * exception, and only "debited" and "insufficient" are final.
 */
export class TradingClient implements Trading {
  private readonly url: string;
  private readonly http: typeof fetch;
  private readonly limit;
  private readonly retry;
  private readonly trading;

  constructor(private readonly settings: TradingClientSettings) {
    this.url = `${settings.baseUrl.replace(/\/+$/, "")}/v1/internal/debits`;
    this.http = settings.fetch ?? fetch;
    this.limit = concurrencyLimit(settings);
    this.retry = retryPolicy(settings, (error) => mayPassSoon(rootOf(error)));
    this.trading = wrap(circuitPolicy(settings), attemptTimeout(settings));
  }

  async debit(request: DebitRequest): Promise<DebitOutcome> {
    // A circuit that opens between two attempts refuses the next one, but the first may have reached trading.
    let sent = false;
    let tokenRenewed = false;
    try {
      return await this.limit.execute(() =>
        this.retry.execute(async () => {
          const token = await this.serviceToken();
          return this.trading.execute(async ({ signal }) => {
            sent = true;
            const response = await this.post(request, token, signal);
            if (response.status === 401 && !tokenRenewed) {
              tokenRenewed = true;
              this.settings.tokens.forget();
              await response.body?.cancel();
              throw new StaleToken();
            }
            return outcomeOf(response);
          });
        }),
      );
    } catch (error) {
      if (refusedAtOnce(rootOf(error)) && !sent) return { kind: "not_sent", reason: reasonOf(error) };
      return { kind: "unknown", reason: reasonOf(error) };
    }
  }

  private async serviceToken(): Promise<string> {
    try {
      return await this.settings.tokens.token();
    } catch (error) {
      throw new NoServiceToken(error);
    }
  }

  private post({ withdrawalId, tenantId, userId, amount, correlationId }: DebitRequest, token: string, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json",
      "idempotency-key": withdrawalId,
    };
    if (correlationId !== undefined) headers["x-correlation-id"] = correlationId;
    return this.http(this.url, { method: "POST", headers, body: JSON.stringify({ withdrawalId, tenantId, userId, amount }), signal });
  }
}

async function outcomeOf(response: Response): Promise<DebitOutcome> {
  if (response.status === 409) {
    await response.body?.cancel();
    return { kind: "insufficient" };
  }
  if (!response.ok) throw await unexpectedStatus(response);
  const answer = parseJson(await response.text());
  if (isObject(answer) && answer["status"] === "debited") return { kind: "debited" };
  return { kind: "unknown", reason: "trading's answer is no debit result" };
}
