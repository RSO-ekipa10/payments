import { isUuid } from "../domain/consumed-events.js";
import type { Deposit } from "../domain/deposit.js";
import type { Withdrawal } from "../domain/withdrawal.js";
import { ValidationFailed } from "../usecases/errors.js";

// The routes' answers as JSON schemas (contracts/openapi.yaml has the same shapes; tests/support/contracts checks them),
// and the checks of their input. Input is checked by hand, not by a schema: the schema check would coerce "500" or true
// into a number.

const fieldError = {
  type: "object",
  properties: { field: { type: "string" }, message: { type: "string" } },
} as const;

export const problemSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: { type: "integer" },
    detail: { type: "string" },
    instance: { type: "string" },
    code: { type: "string" },
    errors: { type: "array", items: fieldError },
    // A rejected withdrawal is stored: its 409 or 503 names it.
    withdrawalId: { type: "string" },
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

const text = { type: "string" } as const;
const textOrNull = { type: ["string", "null"] } as const;

const depositSchema = {
  type: "object",
  properties: {
    id: text,
    userId: text,
    amount: { type: "integer" },
    status: text,
    checkoutUrl: textOrNull,
    failureReason: textOrNull,
    expiresAt: text,
    createdAt: text,
    updatedAt: text,
    completedAt: textOrNull,
  },
} as const;

const withdrawalSchema = {
  type: "object",
  properties: {
    id: text,
    userId: text,
    amount: { type: "integer" },
    status: text,
    reason: textOrNull,
    createdAt: text,
    updatedAt: text,
    completedAt: textOrNull,
  },
} as const;

export const schemas = {
  health: {
    response: {
      200: { type: "object", properties: { status: text } },
      ...errorResponses,
    },
  },
  deposit: { response: { 200: depositSchema, 201: depositSchema, ...errorResponses } },
  withdrawal: { response: { 200: withdrawalSchema, 202: withdrawalSchema, ...errorResponses } },
} as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The body of a money request: an object with `amount` and nothing else. Whether the amount is one is the use case's to say. */
export function amountOf(body: unknown): unknown {
  if (!isObject(body)) throw new ValidationFailed([{ field: "body", message: "must be a JSON object" }]);
  const problems = Object.keys(body)
    .filter((field) => field !== "amount")
    .map((field) => ({ field, message: "is not allowed" }));
  if (!("amount" in body)) problems.push({ field: "amount", message: "is required" });
  if (problems.length > 0) throw new ValidationFailed(problems);
  return body["amount"];
}

/** The `{id}` of a path: a UUID, in lower case. */
export function resourceId(value: unknown): string {
  if (!isUuid(value)) throw new ValidationFailed([{ field: "id", message: "must be a UUID" }]);
  return value.toLowerCase();
}

const isoOrNull = (date: Date | null): string | null => date?.toISOString() ?? null;

/** A deposit as the API shows it: no tenant, no key or digest, nothing of the provider's but the payment page. */
export const depositView = (deposit: Deposit) => ({
  id: deposit.id,
  userId: deposit.userId,
  amount: deposit.amount,
  status: deposit.status,
  checkoutUrl: deposit.checkoutUrl,
  failureReason: deposit.failureReason,
  expiresAt: deposit.expiresAt.toISOString(),
  createdAt: deposit.createdAt.toISOString(),
  updatedAt: deposit.updatedAt.toISOString(),
  completedAt: isoOrNull(deposit.completedAt),
});

/** A withdrawal as the API shows it: no tenant, no key or digest, nothing of the jobs' bookkeeping or the provider's. */
export const withdrawalView = (withdrawal: Withdrawal) => ({
  id: withdrawal.id,
  userId: withdrawal.userId,
  amount: withdrawal.amount,
  status: withdrawal.status,
  reason: withdrawal.reason,
  createdAt: withdrawal.createdAt.toISOString(),
  updatedAt: withdrawal.updatedAt.toISOString(),
  completedAt: isoOrNull(withdrawal.completedAt),
});
