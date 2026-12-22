import { describe, expect, it } from "vitest";
import { FakeTrading } from "../../src/adapters/memory/fake-trading.js";
import { TENANT_A, TENANT_B } from "../support/harness.js";

const debit = { withdrawalId: "w-1", tenantId: TENANT_A, userId: "user-1", amount: 300 };

describe("FakeTrading", () => {
  it("debits once per withdrawal id, and refuses what the credits do not cover", async () => {
    const trading = new FakeTrading(500);

    expect(await trading.debit(debit)).toEqual({ kind: "debited" });
    expect(await trading.debit(debit)).toEqual({ kind: "debited" });
    expect(await trading.debit({ ...debit, withdrawalId: "w-2" })).toEqual({ kind: "insufficient" });

    expect(trading.creditsOf(TENANT_A, "user-1")).toBe(200);
    expect(trading.creditsOf(TENANT_B, "user-1")).toBe(500);
    expect(trading.hasDebited("w-1")).toBe(true);
    expect(trading.requests).toHaveLength(3);
  });

  it("gives a refund once, and only for a withdrawal it debited", async () => {
    const trading = new FakeTrading();
    trading.setCredits(TENANT_A, "user-1", 1000);
    await trading.debit(debit);

    trading.refund(debit);
    trading.refund(debit);
    trading.refund({ ...debit, withdrawalId: "never-debited" });

    expect(trading.creditsOf(TENANT_A, "user-1")).toBe(1000);
    expect(trading.hasDebited("w-1")).toBe(false);
  });

  it("answers scripted outcomes without touching a balance, and loses answers after debiting", async () => {
    const trading = new FakeTrading(1000);
    trading.answerNext({ kind: "not_sent", reason: "circuit open" });
    expect(await trading.debit(debit)).toEqual({ kind: "not_sent", reason: "circuit open" });
    expect(trading.creditsOf(TENANT_A, "user-1")).toBe(1000);

    trading.loseNextAnswers();
    expect((await trading.debit(debit)).kind).toBe("unknown");
    expect(trading.creditsOf(TENANT_A, "user-1")).toBe(700);
    expect(await trading.debit(debit)).toEqual({ kind: "debited" });
  });
});
