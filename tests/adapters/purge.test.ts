import type pg from "pg";
import { describe, expect, it } from "vitest";
import { PURGE_BATCH, purge } from "../../src/adapters/postgres/postgres-repositories.js";

const CUTOFF = new Date("2026-11-01T10:00:00.000Z");

/** A table with this many rows before the cutoff. */
function tableWith(rows: number) {
  const deletes: { sql: string; values: unknown[] }[] = [];
  const db = {
    query: (sql: string, values: unknown[]) => {
      deletes.push({ sql, values });
      const rowCount = Math.min(rows, PURGE_BATCH);
      rows -= rowCount;
      return Promise.resolve({ rowCount });
    },
  } as unknown as Pick<pg.Pool, "query">;
  return { db, deletes };
}

describe("purge", () => {
  it.each([
    [0, 1],
    [3, 1],
    [PURGE_BATCH, 2],
    [2 * PURGE_BATCH + 7, 3],
  ])("deletes %i old rows in %i statements, each of a bounded size", async (rows, statements) => {
    const { db, deletes } = tableWith(rows);

    await expect(purge(db, "shared.inbox", "processed_at", CUTOFF)).resolves.toBe(rows);

    expect(deletes).toHaveLength(statements);
    for (const { sql, values } of deletes) {
      expect(sql).toMatch(new RegExp(`^DELETE FROM shared\\.inbox .*WHERE processed_at < \\$1 LIMIT ${PURGE_BATCH}`));
      expect(values).toEqual([CUTOFF]);
    }
  });
});
