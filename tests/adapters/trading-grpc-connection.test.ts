import dns from "node:dns";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { Client } from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TradingGrpcClient } from "../../src/adapters/trading/trading-grpc-client.js";
import type { TradingGrpcClientSettings } from "../../src/adapters/trading/trading-grpc-client.js";
import type { DebitOutcome } from "../../src/usecases/ports.js";
import { GrpcTrading } from "../support/grpc-trading.js";
import { TENANT_A } from "../support/harness.js";
import { Wire } from "../support/wire.js";

const withdrawal = (n: number) => `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`;
const debit = { withdrawalId: withdrawal(1), tenantId: TENANT_A, userId: "user-1", amount: 300 };
const another = { ...debit, withdrawalId: withdrawal(2) };
/** Every debit is one attempt, and no circuit hides what the connection does. */
const BARE = { attempts: 1, breakerAfter: 1_000_000 };
const NAME = "dns:///trading-grpc.test";
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const realTimeout = setTimeout;

/** The timers and the clock go on only here, step by step. The sockets are real, and each step waits for their work. */
async function pass(ms: number, step = 100): Promise<void> {
  for (let passed = 0; passed < ms; passed += step) {
    await vi.advanceTimersByTimeAsync(step);
    await new Promise((resolve) => realTimeout(resolve, 2));
    // On a busy machine the 2 ms may be over before the first of them had its turn.
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
}

async function ended(work: Promise<DebitOutcome>): Promise<DebitOutcome> {
  let over = false;
  void work.finally(() => (over = true));
  while (!over) await pass(100);
  return work;
}

/** What the DNS knows about every name. With no address the name does not exist. */
function resolveTo(...hosts: string[]) {
  const answer = { hosts };
  const unknown = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  const lookup = () => (answer.hosts.length === 0 ? Promise.reject(unknown) : Promise.resolve(answer.hosts.map((address) => ({ address, family: 4 }))));
  vi.spyOn(dns.promises, "lookup").mockImplementation(lookup as unknown as typeof dns.promises.lookup);
  return answer;
}

describe("the connection of the TradingGrpcClient", () => {
  const cleanups: (() => unknown)[] = [];
  let server: GrpcTrading;
  beforeEach(async () => {
    server = await tradingAt("127.0.0.1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function tradingAt(host: string, port?: number): Promise<GrpcTrading> {
    const trading = new GrpcTrading(host);
    await trading.start(port);
    cleanups.push(() => trading.stop());
    return trading;
  }
  function clientOf(address: string, settings: Partial<TradingGrpcClientSettings> = {}): TradingGrpcClient {
    const client = new TradingGrpcClient({ address, tokens: { token: () => Promise.resolve("svc"), forget: () => undefined }, ...settings });
    cleanups.push(() => client.close());
    return client;
  }
  async function wireToTrading(): Promise<Wire> {
    const wire = new Wire(() => server.port);
    await wire.start();
    cleanups.push(() => wire.stop());
    return wire;
  }

  it("is there for the first debit after trading's return, however long it was away", async () => {
    const [asking, quiet] = [clientOf(`127.0.0.1:${server.port}`, BARE), clientOf(`localhost:${server.port}`)];
    resolveTo("127.0.0.1");
    for (const client of [asking, quiet]) expect(await ended(client.debit(another))).toEqual({ kind: "debited" });
    server.stop();
    for (let minute = 0; minute < 10; minute += 1) {
      await pass(MINUTE, 2 * SECOND);
      expect(await ended(asking.debit(debit))).toMatchObject({ kind: "unknown", reason: expect.stringContaining("UNAVAILABLE") });
    }

    await server.start();
    for (const client of [asking, quiet]) expect(await ended(client.debit(debit))).toEqual({ kind: "debited" });
  });

  it("is there as soon as the name has its first address, and asks the DNS for nothing but addresses", async () => {
    const answer = resolveTo();
    const settings = vi.spyOn(dns.promises, "resolveTxt");
    const client = clientOf(`${NAME}:${server.port}`, BARE);
    for (let minute = 0; minute < 10; minute += 1) {
      expect(await ended(client.debit(debit))).toMatchObject({ kind: "unknown", reason: expect.stringContaining("Name resolution failed") });
      await pass(MINUTE, 5 * SECOND);
    }

    answer.hosts = ["127.0.0.1"];
    expect(await ended(client.debit(debit))).toEqual({ kind: "debited" });
    expect(settings).not.toHaveBeenCalled();
  });

  it("follows trading to a new address before the next debit", async () => {
    const answer = resolveTo("127.0.0.1");
    const client = clientOf(`${NAME}:${server.port}`, BARE);
    expect(await ended(client.debit(another))).toEqual({ kind: "debited" });
    const moved = await tradingAt("127.0.0.2", server.port);
    server.stop();
    await pass(SECOND);
    answer.hosts = ["127.0.0.2"];

    await pass(5 * SECOND);
    expect(await ended(client.debit(debit))).toEqual({ kind: "debited" });
    expect(moved.credits).toBe(700);
  });

  /** The address of a machine that is gone, as far as a client can tell: a connection to it never gets anywhere. */
  async function deadAddress(): Promise<string> {
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(server.port, "127.0.0.2", resolve));
    cleanups.push(() => silent.close());
    return "127.0.0.2";
  }

  it.each(["a dead address", "no address"])("does not fail the trial of the circuit after a time when the name led to %s", async (where) => {
    const answer = resolveTo(...(where === "no address" ? [] : [await deadAddress()]));
    const client = clientOf(`${NAME}:${server.port}`, { attempts: 1, breakerAfter: 1 });
    expect((await ended(client.debit(debit))).kind).toBe("unknown");
    await pass(9 * SECOND);
    expect(await ended(client.debit(debit))).toEqual({ kind: "not_sent", reason: "circuit open" });

    answer.hosts = ["127.0.0.1"];
    await pass(SECOND);
    expect(await ended(client.debit(debit))).toEqual({ kind: "debited" });
  });

  it("leaves a debit that waits for the connection alone when another one gives up", async () => {
    const waiting: Socket[] = [];
    const gate = createServer((socket) => void waiting.push(socket));
    await new Promise<void>((resolve) => gate.listen(server.port, "127.0.0.2", resolve));
    cleanups.push(() => gate.close(), () => waiting.forEach((socket) => socket.destroy()));
    const client = clientOf(`127.0.0.2:${server.port}`, BARE);

    const first = client.debit(another);
    await pass(2 * SECOND);
    const second = client.debit(debit);
    expect((await ended(first)).kind).toBe("unknown");
    // The connection both have waited for comes at last. The clock stands still until the debit is through: its second
    // left would be over before a busy machine has done the handshake.
    for (const socket of waiting) socket.pipe(connect(server.port, "127.0.0.1")).pipe(socket);
    while (server.received.length === 0) await new Promise((resolve) => realTimeout(resolve, 1));
    expect(await ended(second)).toEqual({ kind: "debited" });
  });

  it("stays after an answer of trading itself, also while trading ends it", async () => {
    const closed = vi.spyOn(Client.prototype, "close");
    const client = clientOf(`127.0.0.1:${server.port}`, BARE);
    let answer = (): void => undefined;
    server.beforeAnswer = () => new Promise<void>((resolve) => (answer = resolve));
    const refused = client.debit({ ...debit, amount: 5000 });
    await pass(SECOND);
    server.drain();
    await pass(500);
    answer();

    expect(await ended(refused)).toEqual({ kind: "insufficient" });
    await pass(5 * SECOND);
    expect(closed).not.toHaveBeenCalled();
  });

  it("spreads the debits over all addresses of the name, also after one was gone for long", async () => {
    const second = await tradingAt("127.0.0.2", server.port);
    resolveTo("127.0.0.1", "127.0.0.2");
    server.credits = second.credits = 1_000_000;
    const client = clientOf(`${NAME}:${server.port}`);
    let made = 0;
    const debits = async (count: number) => {
      for (let n = 0; n < count; n += 1) expect(await ended(client.debit({ ...debit, withdrawalId: withdrawal((made += 1)) }))).toEqual({ kind: "debited" });
    };
    const shares = async () => {
      const before = [server.received.length, second.received.length] as const;
      await debits(10);
      return [server.received.length - before[0], second.received.length - before[1]];
    };
    await debits(1);
    await pass(SECOND);
    expect(await shares()).toEqual([5, 5]);

    server.stop();
    expect(await shares()).toEqual([0, 10]);
    await pass(10 * MINUTE, 2 * SECOND);

    await server.start();
    await pass(4 * SECOND);
    expect(await shares()).toEqual([5, 5]);
  });

  it("is given up within one debit when its other end is gone without a word", async () => {
    const wire = await wireToTrading();
    const client = clientOf(`127.0.0.1:${wire.port}`);
    expect(await ended(client.debit(another))).toEqual({ kind: "debited" });
    wire.goDead();
    await pass(10 * SECOND);

    const began = Date.now();
    expect(await ended(client.debit(debit))).toEqual({ kind: "debited" });
    expect(Date.now() - began).toBeLessThan(5 * SECOND);
    expect(server.credits).toBe(400);
  });

  it("carries nothing, and stays, while no debit uses it", async () => {
    const wire = await wireToTrading();
    const client = clientOf(`127.0.0.1:${wire.port}`);
    expect(await ended(client.debit(debit))).toEqual({ kind: "debited" });
    await pass(SECOND);
    const { sent } = wire;

    await pass(5 * MINUTE, SECOND);
    expect(wire.sent).toBe(sent);
    expect(wire.open).toBe(1);
  });
});
