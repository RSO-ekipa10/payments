import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHarness } from "../support/harness.js";

// What Node itself turns away before Fastify has a request, at the level that logs the most.

let h: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => {
  h = await createHarness({ logLevel: "trace" });
  await h.app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await h.app.close();
});

describe("a request that cannot be parsed", () => {
  it("is logged with the reason and without its bytes, which hold the token", async () => {
    const socket = connect((h.app.server.address() as AddressInfo).port, "127.0.0.1");
    let answer = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => (answer += chunk));
    socket.write("GET /v1/deposits/1 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer secret-token\r\nbroken header\r\n\r\n");
    await once(socket, "close");

    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    const line = await vi.waitFor(() => h.logLines.find((written) => written.includes("client error")) ?? expect.fail("not logged"));
    expect(JSON.parse(line)).toMatchObject({ err: { type: "Error", code: expect.stringMatching(/^HPE_/) } });
    // A buffer is logged as the numbers of its bytes.
    for (const form of ["secret-token", [...Buffer.from("secret-token")].join(",")]) expect(h.logLines.join("")).not.toContain(form);
  });
});
