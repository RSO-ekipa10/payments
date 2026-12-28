import { STATUS_CODES } from "node:http";
import { describe, expect, it } from "vitest";
import { AMOUNT_MAX, AMOUNT_MIN } from "../../src/domain/amount.js";
import { DEPOSIT_FAILURE_REASONS, DEPOSIT_STATUSES } from "../../src/domain/deposit.js";
import { WITHDRAWAL_FAILURE_REASONS, WITHDRAWAL_REJECT_REASONS, WITHDRAWAL_STATUSES } from "../../src/domain/withdrawal.js";
import { describedBodies, openapi, schemaErrors } from "../support/contracts.js";
import { createHarness } from "../support/harness.js";

interface Operation {
  security?: unknown[];
  parameters?: { $ref?: string }[];
  responses: Record<string, { $ref?: string; content?: Record<string, unknown> }>;
}

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const operations = Object.entries(openapi["paths"] as Record<string, Record<string, Operation>>).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([method]) => METHODS.has(method))
    .map(([method, operation]) => ({ route: `${method.toUpperCase()} ${path}`, operation })),
);
const schema = (name: string) => openapi["components"].schemas[name];
const sorted = (values: Iterable<string>) => [...values].sort();

describe("contracts/openapi.yaml", () => {
  it("documents exactly the routes the service registers", async () => {
    const h = await createHarness();
    const registered = h.app.registeredRoutes.map((route) => `${route.method} ${route.url.replace(/:(\w+)/g, "{$1}")}`);
    await h.app.close();

    expect(sorted(registered)).toEqual(sorted(operations.map(({ route }) => route)));
  });

  it("leaves only the health probes and the provider's webhook without a bearer token", () => {
    const open = operations.filter(({ operation }) => Array.isArray(operation.security) && operation.security.length === 0).map(({ route }) => route);
    expect(sorted(open)).toEqual(["GET /health/live", "GET /health/ready", "GET /health/startup", "POST /v1/webhooks/payment-provider"]);
  });

  it("knows the 429 of a busy organization wherever a bearer token names one, so not on the webhook", () => {
    for (const { route, operation } of operations) {
      const answer = operation.responses["429"] as { content?: Record<string, { examples?: object }> } | undefined;
      const own = Object.keys(answer?.content?.["application/problem+json"]?.examples ?? {});
      if (operation.security?.length === 0) expect(answer, route).toBeUndefined();
      else if (route.startsWith("POST ")) expect(own, route).toEqual([route.replace("POST /v1/", "too_many_"), "tenant_busy"]);
      else expect(answer, route).toEqual({ $ref: "#/components/responses/TooManyRequests" });
    }
  });

  it("answers every error with problem details", () => {
    for (const { route, operation } of operations) {
      for (const [status, declared] of Object.entries(operation.responses).filter(([code]) => Number(code) >= 400)) {
        const response = declared.$ref ? openapi["components"].responses[declared.$ref.split("/").at(-1) ?? ""] : declared;
        expect(Object.keys(response.content ?? {}), `${route} ${status}`).toEqual(["application/problem+json"]);
      }
    }
  });

  it("shows an example of every body, each one valid", () => {
    for (const { where, schema: described, examples } of describedBodies()) {
      expect(examples, where).not.toHaveLength(0);
      for (const example of examples) expect(schemaErrors(described, example), where).toEqual([]);
    }
  });

  it("shows problems the way the service writes them: type and title follow from code and status", () => {
    for (const { where, status, examples } of describedBodies()) {
      if (status === null || status < 400) continue;
      for (const example of examples as { code: string; detail: string }[]) {
        const type = `urn:chance:problem:${example.code.replaceAll("_", "-")}`;
        expect(example, where).toMatchObject({ type, title: STATUS_CODES[status], status, instance: expect.stringMatching(/^\//) });
        expect(example.detail, where).toMatch(/\S/);
      }
    }
  });

  it("needs an Idempotency-Key on both money POSTs", () => {
    for (const route of ["POST /v1/deposits", "POST /v1/withdrawals"]) {
      const operation = operations.find((candidate) => candidate.route === route)?.operation;
      expect(operation?.parameters?.map((parameter) => parameter.$ref), route).toContain("#/components/parameters/IdempotencyKey");
    }
  });

  it("knows the same states, reasons and amount bounds as the domain", () => {
    expect(sorted(schema("Deposit").properties.status.enum)).toEqual(sorted(DEPOSIT_STATUSES));
    expect(sorted(schema("Deposit").properties.failureReason.enum.filter(Boolean))).toEqual(sorted(DEPOSIT_FAILURE_REASONS));
    expect(sorted(schema("Withdrawal").properties.status.enum)).toEqual(sorted(WITHDRAWAL_STATUSES));
    expect(sorted(schema("Withdrawal").properties.reason.enum.filter(Boolean))).toEqual(sorted([...WITHDRAWAL_REJECT_REASONS, ...WITHDRAWAL_FAILURE_REASONS]));
    expect(schema("Amount")).toMatchObject({ type: "integer", minimum: AMOUNT_MIN, maximum: AMOUNT_MAX });
  });
});
