import { describe, expect, it } from "vitest";
import { MemoryEventPublisher } from "../../src/adapters/memory/memory-publisher.js";
import { OutboxRelay } from "../../src/adapters/outbox/relay.js";
import type { RelayOptions } from "../../src/adapters/outbox/relay.js";
import { depositSucceededEvent } from "../../src/domain/events.js";
import { eventContext, outboxMessage } from "../../src/usecases/support.js";
import { TENANT_A, caller, createCore } from "../support/harness.js";

type Core = ReturnType<typeof createCore>;

/** Writes the n-th DepositSucceeded (amount n) to the outbox, a millisecond after the one before. */
async function addEvent(core: Core, n: number): Promise<void> {
  core.clock.advanceMs(1);
  const now = core.clock.now();
  const deposit = { id: `018f3c1e-7a00-7000-8000-${String(n).padStart(12, "0")}`, tenantId: TENANT_A, userId: "user-1", amount: n };
  const event = depositSucceededEvent(deposit, now, eventContext(core.deps, caller("user-1", n), now));
  await core.store.transaction((repositories) => repositories.outbox.add(outboxMessage("DepositSucceeded", event, deposit.id, now)));
}

/** `count` events in a known order, and a relay over them. */
async function withEvents(count: number, options: Partial<RelayOptions> = {}) {
  const core = createCore();
  for (let n = 1; n <= count; n += 1) await addEvent(core, n);
  const publisher = new MemoryEventPublisher();
  const relay = new OutboxRelay({ store: core.store, publisher, clock: core.clock, logger: core.logger, pollMs: 5, maxBackoffMs: 20, ...options });
  return { ...core, core, publisher, relay };
}

const amounts = (publisher: MemoryEventPublisher) => publisher.published.map((message) => (message.event.data as { amount: number }).amount);

/** Polls the condition until it holds; fails after `ms`. */
async function eventually(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the condition did not come true in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("OutboxRelay", () => {
  it("publishes the rows oldest first under their subjects, with the event id as message id, and marks them", async () => {
    const { relay, publisher, store, clock } = await withEvents(3);

    await expect(relay.runOnce()).resolves.toEqual({ published: 3, failed: false });

    expect(amounts(publisher)).toEqual([1, 2, 3]);
    for (const { subject, event, messageId } of publisher.published) {
      expect(messageId).toBe(event.id);
      expect(subject).toBe(`chance.payments.DepositSucceeded.${event.tenantid}`);
    }
    expect(store.snapshot().outbox.map((row) => row.publishedAt)).toEqual([clock.now(), clock.now(), clock.now()]);
  });

  it("never publishes a marked row again", async () => {
    const { relay, publisher } = await withEvents(2);
    await relay.runOnce();

    await expect(relay.runOnce()).resolves.toEqual({ published: 0, failed: false });
    expect(publisher.published).toHaveLength(2);
  });

  it("ends the batch at the first failure and keeps the order for the next poll", async () => {
    const { relay, publisher, store, logger } = await withEvents(3);
    publisher.failNext = 1;

    await expect(relay.runOnce()).resolves.toEqual({ published: 0, failed: true });
    const [first, second] = store.snapshot().outbox;
    expect(first).toMatchObject({ publishedAt: null, attempts: 1, lastError: "The broker is unavailable" });
    expect(second).toMatchObject({ publishedAt: null, attempts: 0, lastError: null });
    expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", fields: expect.objectContaining({ attempts: 1 }) }));

    await expect(relay.runOnce()).resolves.toEqual({ published: 3, failed: false });
    expect(amounts(publisher)).toEqual([1, 2, 3]);
  });

  it("keeps the rows published before a failure in the same batch", async () => {
    const { relay, publisher, store } = await withEvents(3);
    const publish = publisher.publish.bind(publisher);
    publisher.publish = (subject, event, messageId) =>
      publisher.published.length === 1 ? Promise.reject(new Error("connection reset")) : publish(subject, event, messageId);

    await expect(relay.runOnce()).resolves.toEqual({ published: 1, failed: true });
    const rows = store.snapshot().outbox;
    expect(rows.map((row) => row.publishedAt !== null)).toEqual([true, false, false]);
    expect(rows[1]).toMatchObject({ attempts: 1, lastError: "connection reset" });
  });

  it("publishes again what it could not mark, since the batch rolls back", async () => {
    const { relay, publisher, store } = await withEvents(1);
    const transaction = store.transaction.bind(store);
    let broken = true;
    store.transaction = (work) =>
      transaction((repositories) => {
        if (!broken) return work(repositories);
        broken = false;
        const outbox = { ...repositories.outbox, markPublished: () => Promise.reject(new Error("database is down")) };
        return work({ ...repositories, outbox });
      });

    await expect(relay.runOnce()).rejects.toThrow("database is down");
    await expect(relay.runOnce()).resolves.toEqual({ published: 1, failed: false });

    // At least once: the same event twice, with the same id for the consumers to drop the repeat.
    expect(publisher.published.map((message) => message.messageId)).toEqual([publisher.published[0]?.messageId, publisher.published[0]?.messageId]);
    expect(store.snapshot().outbox[0]?.publishedAt).not.toBeNull();
  });

  it("claims one batch per poll", async () => {
    const { relay, publisher } = await withEvents(5, { batchSize: 2 });

    await expect(relay.runOnce()).resolves.toEqual({ published: 2, failed: false });
    expect(amounts(publisher)).toEqual([1, 2]);
  });

  it("goes on at once after a full batch, and waits pollMs after one that was not", async () => {
    const { relay, publisher } = await withEvents(5, { batchSize: 2, pollMs: 60_000 });

    relay.start();
    await eventually(() => publisher.published.length === 5);
    // Stopping interrupts the long wait instead of sitting it out.
    await relay.stop();

    expect(amounts(publisher)).toEqual([1, 2, 3, 4, 5]);
  });

  it("polls in the background, gets over failed publishes and stops cleanly", async () => {
    const { relay, publisher, store, core } = await withEvents(2);
    publisher.failNext = 2;

    relay.start();
    relay.start();
    await eventually(() => publisher.published.length === 2);
    await relay.stop();
    expect(store.snapshot().outbox.every((row) => row.publishedAt !== null)).toBe(true);

    // Stopped for good: a new event stays in the outbox.
    await addEvent(core, 9);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(publisher.published).toHaveLength(2);
    expect(store.snapshot().outbox.filter((row) => row.publishedAt === null)).toHaveLength(1);
  });

  it("keeps polling while the outbox cannot be read, and logs each failure", async () => {
    const { relay, store, logger } = await withEvents(1);
    const transaction = store.transaction.bind(store);
    let outages = 2;
    store.transaction = (work) => {
      if (outages === 0) return transaction(work);
      outages -= 1;
      return Promise.reject(new Error("database is down"));
    };

    relay.start();
    await eventually(() => store.snapshot().outbox.every((row) => row.publishedAt !== null));
    await relay.stop();

    expect(logger.lines.filter((line) => line.level === "error")).toHaveLength(2);
  });

  describe("purge", () => {
    const DAY = 86_400_000;

    it("deletes the published rows past the retention, and keeps the newer and the unpublished ones", async () => {
      const { relay, store, clock, core } = await withEvents(2, { retentionMs: 10 * DAY });
      await relay.runOnce();
      clock.advanceMs(5 * DAY);
      await addEvent(core, 3);
      await relay.runOnce();
      await addEvent(core, 4);
      clock.advanceMs(6 * DAY);

      await expect(relay.purgeIfDue()).resolves.toBe(2);

      expect(store.snapshot().outbox.map((row) => (row.payload.data as { amount: number }).amount)).toEqual([3, 4]);
    });

    it("keeps published rows for 30 days by default, the stream's max age", async () => {
      const { relay, store, clock } = await withEvents(1);
      await relay.runOnce();

      // Exactly 30 days: still kept.
      clock.advanceMs(30 * DAY);
      await expect(relay.purgeIfDue()).resolves.toBe(0);
      // The next purge, an hour later, finds it past the retention.
      clock.advanceMs(3_600_000);
      await expect(relay.purgeIfDue()).resolves.toBe(1);
      expect(store.snapshot().outbox).toEqual([]);
    });

    it("purges at most once per interval, also after a purge that failed", async () => {
      const { relay, store, clock, logger } = await withEvents(1, { retentionMs: DAY, purgeEveryMs: 3_600_000 });
      await relay.runOnce();
      clock.advanceMs(2 * DAY);
      const { outbox } = store.repositories;
      const purge = outbox.purgePublished.bind(outbox);
      let calls = 0;
      outbox.purgePublished = (olderThan) => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("database is down")) : purge(olderThan);
      };

      await expect(relay.purgeIfDue()).rejects.toThrow("database is down");
      await expect(relay.purgeIfDue()).resolves.toBe(0);
      clock.advanceMs(3_600_000);
      await expect(relay.purgeIfDue()).resolves.toBe(1);

      expect(calls).toBe(2);
      expect(logger.lines).toContainEqual(expect.objectContaining({ level: "info", fields: { purged: 1 } }));
    });

    it("purges from the background loop and logs a failed purge as a warning without stopping", async () => {
      const { relay, store, clock, logger } = await withEvents(1, { retentionMs: DAY });
      await relay.runOnce();
      clock.advanceMs(2 * DAY);
      store.repositories.outbox.purgePublished = () => Promise.reject(new Error("database is down"));

      relay.start();
      await eventually(() => logger.lines.some((line) => line.level === "warn"));
      await relay.stop();

      expect(logger.lines).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining("trying again later") }));
    });
  });
});
