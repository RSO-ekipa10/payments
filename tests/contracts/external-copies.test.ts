import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const file = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** The table of contracts/README.md: which file of which repository each copy is, and its checksum. */
const listed = [...readFileSync(file("contracts/README.md"), "utf8").matchAll(/^\| `(external\/[^`]+)` \| `([^`]+)`, `([^`]+)` \| `([0-9a-f]{64})` \|$/gm)].map(
  ([, copy = "", repository = "", path = "", sha256 = ""]) => ({ copy, origin: file(`../${repository}/${path}`), sha256 }),
);

describe("contracts/external", () => {
  it("holds the copies the README lists, and nothing else", () => {
    expect(readdirSync(file("contracts/external")).map((name) => `external/${name}`)).toEqual(listed.map(({ copy }) => copy));
  });

  it.each(listed)("has $copy as it was when its checksum was taken", ({ copy, sha256 }) => {
    expect(createHash("sha256").update(readFileSync(file(`contracts/${copy}`))).digest("hex")).toBe(sha256);
  });

  // The service reads them at start. The tests run from the source, where they always are.
  it("goes into the image, past the .dockerignore", () => {
    expect(readFileSync(file("Dockerfile"), "utf8")).toMatch(/^COPY contracts\/external \.\/contracts\/external$/m);
    const ignored = readFileSync(file(".dockerignore"), "utf8").split("\n");
    expect(ignored.indexOf("!contracts/external")).toBeGreaterThan(ignored.indexOf("contracts"));
  });

  // Only where the other repository is checked out beside this one, so not in the pipeline.
  it.each(listed.filter(({ origin }) => existsSync(origin)))("has $copy as its owner has it now", ({ copy, origin }) => {
    expect(readFileSync(file(`contracts/${copy}`)).equals(readFileSync(origin))).toBe(true);
  });
});
