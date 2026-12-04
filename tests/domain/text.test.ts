import { describe, expect, it } from "vitest";
import { LAST_ERROR_MAX_LENGTH, isStorableText, toStorableText } from "../../src/domain/text.js";

describe("text for PostgreSQL", () => {
  it("keeps any text without NUL and without half a surrogate pair, whole pairs included", () => {
    for (const text of ["", "plain", "Čebelarstvo – Ptuj", "🐝 hive", "line\nbreak and\ttab"]) expect(isStorableText(text)).toBe(true);
  });

  it.each([
    ["a NUL", "card\u0000declined"],
    ["the first half of a pair alone", "x\ud83d"],
    ["the second half alone", "\udc1dx"],
    ["two halves the wrong way round", "\udc1d\ud83d"],
  ])("finds %s not storable", (_case, text) => {
    expect(isStorableText(text)).toBe(false);
  });

  it("replaces NUL and half pairs with U+FFFD and keeps whole pairs", () => {
    expect(toStorableText("a\u0000b\ud800c🐝", 100)).toBe("a�b�c🐝");
  });

  it("cuts first, so a pair the cut splits becomes U+FFFD too, and the result always is storable", () => {
    const cut = toStorableText("ab🐝", 3);
    expect(cut).toBe("ab�");
    expect(isStorableText(cut)).toBe(true);
    expect(toStorableText("x".repeat(600), LAST_ERROR_MAX_LENGTH)).toHaveLength(500);
  });
});
