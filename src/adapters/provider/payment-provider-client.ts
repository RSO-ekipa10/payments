import { CURRENCY } from "../../domain/amount.js";
import { isStorableText } from "../../domain/text.js";
import { PaymentProviderKeyReused, PaymentProviderRejected, PaymentProviderUnavailable } from "../../usecases/errors.js";
import type {
  CheckoutSessionStatus,
  CreateCheckoutSessionInput,
  CreatePayoutInput,
  PaymentProvider,
  PayoutStatus,
  ProviderCheckoutSession,
  ProviderPayout,
} from "../../usecases/ports.js";
import { UnexpectedStatus, describeFailure, isObject, isOutage, parseJson, resiliencePolicy, unexpectedStatus } from "../http/resilience.js";
import type { ResilienceSettings } from "../http/resilience.js";

export interface PaymentProviderClientSettings extends ResilienceSettings {
  /** e.g. http://payment-provider:8080 */
  baseUrl: string;
  /** The one merchant's key; it leaves only in the Authorization header. */
  apiKey: string;
}

const SESSION_STATUSES: ReadonlySet<string> = new Set<CheckoutSessionStatus>(["open", "completed", "declined", "expired"]);
const PAYOUT_STATUSES: ReadonlySet<string> = new Set<PayoutStatus>(["pending", "paid", "failed"]);

// An answer the contract does not know is as useless as none. The ids and the URL end up in a deposit or withdrawal
// row, so text PostgreSQL cannot store (a NUL, half a surrogate pair) would fail every later save.
const unknownAnswer = (what: string) => new PaymentProviderUnavailable(`The payment provider's answer is no ${what}`);
const storable = (value: unknown): value is string => typeof value === "string" && isStorableText(value);

function dateOrNull(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function textEntries(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function toSession(body: unknown): ProviderCheckoutSession {
  if (!isObject(body)) throw unknownAnswer("checkout session");
  const { id, url, status, amount } = body;
  if (!storable(id) || !storable(url) || typeof amount !== "number" || typeof status !== "string" || !SESSION_STATUSES.has(status)) {
    throw unknownAnswer("checkout session");
  }
  return { id, url, status: status as CheckoutSessionStatus, amount, expiresAt: dateOrNull(body["expiresAt"]), metadata: textEntries(body["metadata"]) };
}

function toPayout(body: unknown): ProviderPayout {
  if (!isObject(body)) throw unknownAnswer("payout");
  const { id, status, amount, destination, failureReason } = body;
  if (!storable(id) || !storable(destination) || typeof amount !== "number" || typeof status !== "string" || !PAYOUT_STATUSES.has(status)) {
    throw unknownAnswer("payout");
  }
  return {
    id,
    status: status as PayoutStatus,
    amount,
    destination,
    metadata: textEntries(body["metadata"]),
    failureReason: typeof failureReason === "string" ? failureReason : null,
  };
}

interface Call {
  method: "GET" | "POST";
  path: string;
  /** For the errors: names the operation without an id. */
  what: string;
  /** Whose share of the calls it takes; the reads of the jobs and webhooks go one by one and need none. */
  tenantId?: string;
  idempotencyKey?: string;
  body?: unknown;
  /** The code of the 404 that says that there is no such object. */
  unknownCode?: string;
}

/**
 * The provider's REST API under one resilience policy, shared by all its calls. A create call sends the deposit or
 * withdrawal id as Idempotency-Key on every attempt, and so does the job that repeats it later, so a retry after a lost
 * answer gets the first object back (200) instead of paying twice.
 */
export class PaymentProviderClient implements PaymentProvider {
  private readonly base: string;
  private readonly http: typeof fetch;
  private readonly policy;

  constructor(private readonly settings: PaymentProviderClientSettings) {
    this.base = settings.baseUrl.replace(/\/+$/, "");
    this.http = settings.fetch ?? fetch;
    this.policy = resiliencePolicy(settings);
  }

  async createCheckoutSession(input: CreateCheckoutSessionInput): Promise<ProviderCheckoutSession> {
    const { depositId, tenantId, amount, successUrl, cancelUrl } = input;
    const body = { amount, currency: CURRENCY, metadata: { tenantId, depositId }, successUrl, cancelUrl };
    return toSession(await this.send({ method: "POST", path: "/v1/checkout-sessions", what: "creating a checkout session", tenantId, idempotencyKey: depositId, body }));
  }

  async getCheckoutSession(id: string): Promise<ProviderCheckoutSession | null> {
    const body = await this.send({ method: "GET", path: `/v1/checkout-sessions/${encodeURIComponent(id)}`, what: "reading a checkout session", unknownCode: "session_not_found" });
    return body === undefined ? null : toSession(body);
  }

  async createPayout(input: CreatePayoutInput): Promise<ProviderPayout> {
    const { withdrawalId, tenantId, userId, amount } = input;
    const body = { amount, currency: CURRENCY, destination: userId, metadata: { tenantId, withdrawalId } };
    return toPayout(await this.send({ method: "POST", path: "/v1/payouts", what: "creating a payout", tenantId, idempotencyKey: withdrawalId, body }));
  }

  async getPayout(id: string): Promise<ProviderPayout | null> {
    const body = await this.send({ method: "GET", path: `/v1/payouts/${encodeURIComponent(id)}`, what: "reading a payout", unknownCode: "payout_not_found" });
    return body === undefined ? null : toPayout(body);
  }

  /**
   * The parsed body; undefined when the provider says by the code of its 404 that it does not know the object, which ends
   * a deposit or refunds a withdrawal. Any other 404 (a proxy on the way, a wrong base URL) says nothing about it.
   */
  private async send(call: Call): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.settings.apiKey}`, accept: "application/json" };
    if (call.body !== undefined) headers["content-type"] = "application/json";
    if (call.idempotencyKey !== undefined) headers["idempotency-key"] = call.idempotencyKey;
    const body = call.body === undefined ? undefined : JSON.stringify(call.body);
    try {
      return await this.policy.execute(async ({ signal }) => {
        const response = await this.http(`${this.base}${call.path}`, { method: call.method, headers, body, signal });
        if (!response.ok) {
          const refusal = await unexpectedStatus(response);
          if (response.status === 404 && call.unknownCode !== undefined && refusal.code === call.unknownCode) return undefined;
          throw refusal;
        }
        return parseJson(await response.text());
      }, call.tenantId);
    } catch (error) {
      throw failureOf(error, call.what);
    }
  }
}

/** What is left after the retries, named by what the use cases do with it. The text carries no id and no key. */
function failureOf(error: unknown, what: string): Error {
  if (error instanceof UnexpectedStatus && !isOutage(error)) {
    const message = `The payment provider refused ${what} (${error.message})`;
    if (error.status === 409 && error.code === "idempotency_key_reused") return new PaymentProviderKeyReused(message, { cause: error });
    return new PaymentProviderRejected(error.status, error.code, message, { cause: error });
  }
  if (isOutage(error)) return new PaymentProviderUnavailable(`The payment provider is unavailable for ${what} (${describeFailure(error)})`, { cause: error });
  return error instanceof Error ? error : new Error(String(error));
}
