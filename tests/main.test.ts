import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// src/main.ts opens ports and ends the process, so no test starts it: without these the settings could be read, checked
// and documented, and still reach nobody.

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const main = read("src/main.ts").replace(/\s+/g, " ");

describe("src/main.ts", () => {
  it("gives each client of another service the outgoing policy and that service's timeout", () => {
    expect(main).toContain("new PaymentProviderClient({ ...config.outgoing, timeoutMs: config.timeouts.providerMs, ");
    expect(main).toContain("new TradingClient({ ...config.outgoing, timeoutMs: config.timeouts.tradingMs, ");
    expect(main).toContain("new ClientCredentialsToken({ breakerOpenMs: config.outgoing.breakerOpenMs, timeoutMs: config.timeouts.keycloakMs, ");
  });

  it("migrates over a pool without limits, which it closes again", () => {
    expect(main).toMatch(/const pool = createMigrationPool\(databaseUrl\);.*await runMigrations\(pool, logger\);.*finally \{ await pool\.end\(\); \}/);
    expect(main).toContain("await migrate(config.databaseUrl, logger);");
  });

  it("gives the application the limits of the entrance and tells it a database that is away from a bug", () => {
    expect(main).toMatch(/buildApp\(\{ [^}]*isUnavailable: databaseUnavailable, load: config\.load, /);
  });
});

describe("the limits of the service", () => {
  it("are in the chart and in the README under the names the service reads", () => {
    const config = read("src/config.ts");
    const { env } = parse(read("helm/values.yaml")) as { env: Record<string, string> };
    const names = [...config.matchAll(/integer\("((?:OUTGOING|MAX|DATABASE)_[A-Z_]+|[A-Z]+_TIMEOUT_MS)", ([\d_]+)/g)].map(([, name, fallback]) => [name ?? "", fallback?.replaceAll("_", "")] as const);

    expect(names.length).toBeGreaterThanOrEqual(12);
    for (const [name, fallback] of names) {
      expect(env[name], `${name} in the chart`).toBe(fallback);
      expect(read("README.md"), `${name} in the README`).toContain(`\`${name}\``);
    }
  });
});
