import { describe, expect, it } from "vitest";
import { AMOUNT_MAX, AMOUNT_MIN, CURRENCY, isValidAmount, parseAmount } from "../../src/domain/amount.js";
import { DomainError } from "../../src/domain/errors.js";

const violation = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("amount", () => {
  it("is a whole number of EUR cents from 1 to 1 000 000", () => {
    expect([AMOUNT_MIN, AMOUNT_MAX, CURRENCY]).toEqual([1, 1_000_000, "EUR"]);
  });

  it.each([AMOUNT_MIN, 2, 4_999, 999_999, AMOUNT_MAX])("takes %s", (value) => {
    expect(isValidAmount(value)).toBe(true);
    expect(parseAmount(value)).toBe(value);
  });

  it.each<[string, unknown]>([
    ["0", 0],
    ["a negative amount", -100],
    ["a fraction of a cent", 10.5],
    ["one cent over the maximum", AMOUNT_MAX + 1],
    ["NaN", Number.NaN],
    ["infinity", Number.POSITIVE_INFINITY],
    ["an integer past the safe range", 2 ** 60],
    ["the amount as text", "100"],
    ["a boolean", true],
    ["null", null],
    ["nothing", undefined],
    ["an object", { amount: 100 }],
  ])("refuses %s with a DomainError that names the field", (_case, value) => {
    expect(isValidAmount(value)).toBe(false);
    const error = violation(() => parseAmount(value));
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: "invalid_amount", field: "amount" });
  });

  it("names the field it is given", () => {
    expect(violation(() => parseAmount(0, "total"))).toMatchObject({ field: "total", message: "total must be an integer from 1 to 1000000" });
  });
});
