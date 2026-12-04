import { isValidAmount } from "./amount.js";
import type { TenantCreatedData, WithdrawalRefundedData } from "./events.js";
import { isStorableText } from "./text.js";

// Events of other services. What arrives is untrusted until a parser here accepted it: each returns null for anything
// the contract does not allow, and the consumer drops that event instead of retrying it forever.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_MAX_LENGTH = 255;

/** A CloudEvents 1.0 envelope of another publisher, as payments uses it. */
export interface ReceivedEvent<TData = unknown> {
  id: string;
  type: string;
  source: string;
  subject: string;
  time: string;
  /** The tenantid extension, in lower case. */
  tenantId: string;
  correlationId: string;
  causationId: string;
  data: TData;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

/** Text of 1 to 255 characters that PostgreSQL stores as it is: event ids, user ids. */
const isId = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= ID_MAX_LENGTH && isStorableText(value);

/** An attribute payments only passes on: "" when absent or no text; null (the event is refused) when it cannot be stored. */
const passedOn = (value: unknown): string | null => {
  if (typeof value !== "string") return "";
  return isStorableText(value) ? value : null;
};

/**
 * The envelope, or null without specversion 1.0, an id, a type, a UUID tenantid and a data object, or with a text
 * attribute that PostgreSQL cannot store: such an event would fail on every redelivery.
 */
export function parseReceivedEvent(value: unknown): ReceivedEvent | null {
  if (!isObject(value) || value["specversion"] !== "1.0") return null;
  const { id, type, tenantid, data } = value;
  if (!isId(id) || typeof type !== "string" || type === "" || !isStorableText(type) || !isUuid(tenantid) || !isObject(data)) return null;
  const source = passedOn(value["source"]);
  const subject = passedOn(value["subject"]);
  const time = passedOn(value["time"]);
  const correlationId = passedOn(value["correlationid"]);
  const causationId = passedOn(value["causationid"]);
  if (source === null || subject === null || time === null || correlationId === null || causationId === null) return null;
  return { id, type, source, subject, time, tenantId: tenantid.toLowerCase(), correlationId, causationId, data };
}

/** The new tenant's id, which has to be the envelope's tenant too. Name and slug are none of payments' business. */
export function parseTenantCreated(event: ReceivedEvent): TenantCreatedData | null {
  const tenantId = isObject(event.data) ? event.data["tenantId"] : undefined;
  if (!isUuid(tenantId) || tenantId.toLowerCase() !== event.tenantId) return null;
  return { tenantId: event.tenantId };
}

/** Which withdrawal's credits went back, to whom and how many; the tenant is the envelope's. */
export function parseWithdrawalRefunded(event: ReceivedEvent): WithdrawalRefundedData | null {
  if (!isObject(event.data)) return null;
  const { withdrawalId, userId, amount } = event.data;
  if (!isUuid(withdrawalId) || !isId(userId) || !isValidAmount(amount)) return null;
  return { withdrawalId: withdrawalId.toLowerCase(), userId, amount };
}
