import { describe, expect, it } from "vitest";
import { isUuid, parseReceivedEvent, parseTenantCreated, parseWithdrawalRefunded } from "../../src/domain/consumed-events.js";
import type { ReceivedEvent } from "../../src/domain/consumed-events.js";
import { eventErrors } from "../support/contracts.js";

const TENANT = "018f3c1e-7a00-7000-8000-0000000000aa";
const WITHDRAWAL = "018f3c1e-7a00-7000-8000-0000000000e1";

const envelope = (overrides: Record<string, unknown> = {}) => ({
  specversion: "1.0",
  id: "evt-1",
  source: "/chance/tenants",
  type: "si.chance.tenants.TenantCreated.v1",
  subject: `tenant/${TENANT}`,
  time: "2026-11-01T10:00:00.000Z",
  datacontenttype: "application/json",
  tenantid: TENANT,
  correlationid: "corr-1",
  causationid: "req-1",
  data: { tenantId: TENANT, name: "Acme", slug: "acme" },
  ...overrides,
});

const received = (data: unknown, tenantId = TENANT): ReceivedEvent => ({
  id: "evt-1",
  type: "t",
  source: "",
  subject: "",
  time: "",
  tenantId,
  correlationId: "",
  causationId: "",
  data,
});

describe("the envelope of a consumed event", () => {
  it("is read with the tenant in lower case and the passed-on attributes as they came", () => {
    expect(parseReceivedEvent(envelope({ tenantid: TENANT.toUpperCase() }))).toEqual({
      id: "evt-1",
      type: "si.chance.tenants.TenantCreated.v1",
      source: "/chance/tenants",
      subject: `tenant/${TENANT}`,
      time: "2026-11-01T10:00:00.000Z",
      tenantId: TENANT,
      correlationId: "corr-1",
      causationId: "req-1",
      data: { tenantId: TENANT, name: "Acme", slug: "acme" },
    });
  });

  it("takes missing attributes that payments only passes on as empty", () => {
    const { source: _source, correlationid: _correlation, ...bare } = envelope();
    expect(parseReceivedEvent(bare)).toMatchObject({ source: "", correlationId: "" });
  });

  it.each<[string, unknown]>([
    ["no object", "event"],
    ["a list", [envelope()]],
    ["another specversion", envelope({ specversion: "0.3" })],
    ["no id", envelope({ id: undefined })],
    ["an empty id", envelope({ id: "" })],
    ["an id over 255 characters", envelope({ id: "e".repeat(256) })],
    ["an id with NUL", envelope({ id: "evt\u0000" })],
    ["no type", envelope({ type: "" })],
    ["a tenant that is no UUID", envelope({ tenantid: "acme" })],
    ["data that is no object", envelope({ data: "x" })],
    ["a correlation id with half a surrogate pair", envelope({ correlationid: "corr\ud800" })],
    ["a subject with NUL", envelope({ subject: "tenant/\u0000" })],
  ])("is refused for %s", (_case, value) => {
    expect(parseReceivedEvent(value)).toBeNull();
  });
});

describe("TenantCreated", () => {
  it("gives the new tenant's id, which matches the contract's schema", () => {
    const event = parseReceivedEvent(envelope());
    expect(event && parseTenantCreated(event)).toEqual({ tenantId: TENANT });
    expect(eventErrors("TenantCreatedEvent", envelope())).toEqual([]);
  });

  it("is refused when the data names another tenant than the envelope, or none", () => {
    expect(parseTenantCreated(received({ tenantId: "018f3c1e-7a00-7000-8000-0000000000bb" }))).toBeNull();
    expect(parseTenantCreated(received({ tenantId: "acme" }))).toBeNull();
    expect(parseTenantCreated(received(null))).toBeNull();
  });
});

describe("WithdrawalRefunded", () => {
  const data = { withdrawalId: WITHDRAWAL.toUpperCase(), userId: "user-1", amount: 900 };

  it("gives the withdrawal (in lower case), the user and the amount, as its proposed schema has them", () => {
    expect(parseWithdrawalRefunded(received(data))).toEqual({ withdrawalId: WITHDRAWAL, userId: "user-1", amount: 900 });
    expect(eventErrors("WithdrawalRefundedEvent", envelope({ type: "si.chance.trading.WithdrawalRefunded.v1", data: { ...data, withdrawalId: WITHDRAWAL } }))).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["no data", null],
    ["a withdrawal id that is no UUID", { ...data, withdrawalId: "w-1" }],
    ["an empty user id", { ...data, userId: "" }],
    ["a user id over 255 characters", { ...data, userId: "u".repeat(256) }],
    ["a user id with NUL", { ...data, userId: "user\u0000" }],
    ["an amount that is no amount", { ...data, amount: 0 }],
    ["an amount as text", { ...data, amount: "900" }],
  ])("is refused for %s", (_case, value) => {
    expect(parseWithdrawalRefunded(received(value))).toBeNull();
  });
});

describe("isUuid", () => {
  it("takes a UUID in either case and nothing else", () => {
    expect([TENANT, TENANT.toUpperCase(), "acme", 7, `${TENANT}0`].map(isUuid)).toEqual([true, true, false, false, false]);
  });
});
