import type { DebitOutcome, DebitRequest, Trading } from "../../usecases/ports.js";
import { UnexpectedStatus, isObject, parseJson, unexpectedStatus } from "../http/resilience.js";
import { DebitPolicy } from "./debit-policy.js";
import type { DebitPolicySettings } from "./debit-policy.js";

export interface TradingClientSettings extends DebitPolicySettings {
  /** e.g. http://trading:8081 */
  baseUrl: string;
}

const refusesToken = (error: unknown): boolean => error instanceof UnexpectedStatus && error.status === 401;

/**
 * Trading's REST debit, POST /v1/internal/debits, with the service token and the withdrawal id as Idempotency-Key, the
 * same on every attempt.
 */
export class TradingClient implements Trading {
  private readonly url: string;
  private readonly http: typeof fetch;
  private readonly policy: DebitPolicy;

  constructor(settings: TradingClientSettings) {
    this.url = `${settings.baseUrl.replace(/\/+$/, "")}/v1/internal/debits`;
    this.http = settings.fetch ?? fetch;
    this.policy = new DebitPolicy(settings, refusesToken);
  }

  debit(request: DebitRequest): Promise<DebitOutcome> {
    return this.policy.run(request.tenantId, async (token, signal) => outcomeOf(await this.post(request, token, signal)));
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
