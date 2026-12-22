import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerProblemHandlers } from "../../src/web/problems.js";

describe("the error handler", () => {
  it("answers a store that is out of reach with 503 and Retry-After, and any other failure with 500", async () => {
    const app = Fastify({ logger: false });
    registerProblemHandlers(app, (error) => error instanceof RangeError);
    app.get("/v1/deposits/busy", () => {
      throw new RangeError("connect ECONNREFUSED 10.0.0.7:5432");
    });
    app.get("/v1/deposits/broken", () => {
      throw new Error("a bug");
    });

    const busy = await app.inject({ method: "GET", url: "/v1/deposits/busy" });
    const broken = await app.inject({ method: "GET", url: "/v1/deposits/broken" });
    await app.close();

    expect(busy.json()).toMatchObject({ status: 503, code: "database_unavailable", type: "urn:chance:problem:database-unavailable" });
    expect(busy.headers["retry-after"]).toBe("5");
    expect(busy.body).not.toContain("10.0.0.7");
    expect(broken.json()).toMatchObject({ status: 500, code: "internal_error" });
    expect(broken.headers["retry-after"]).toBeUndefined();
  });
});
