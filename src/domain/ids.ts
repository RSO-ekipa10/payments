// Tenants, deposits and withdrawals are named by UUIDs, compared and stored in lower case; a path, a token or an event
// may bring any case, and anything that is no UUID never reaches a query or a schema name.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
