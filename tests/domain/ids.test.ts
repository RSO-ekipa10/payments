import { describe, expect, it } from "vitest";
import { isUuid } from "../../src/domain/ids.js";

describe("isUuid", () => {
  const id = "018f3c1e-7a00-7000-8000-0000000000aa";

  it("takes a UUID in either case", () => {
    expect([id, id.toUpperCase()].every(isUuid)).toBe(true);
  });

  it("refuses anything else, a UUID with something around it too", () => {
    expect(["acme", `${id}0`, ` ${id}`, `${id}\n`, id.replaceAll("-", ""), 7, null, undefined].some(isUuid)).toBe(false);
  });
});
