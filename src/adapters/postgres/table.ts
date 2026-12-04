// How an entity of one tenant maps onto its table. The column of every field is written once, in a map that TypeScript
// checks for completeness, and the INSERT, SELECT and UPDATE statements are built from it, so they cannot drift apart.
// The tenant id is no column: the schema is the tenant's.

type Stored<T> = Omit<T, "tenantId">;
export type ColumnOf<T> = { readonly [K in keyof Stored<T>]-?: string };

export class Table<T extends { id: string; tenantId: string }> {
  private readonly fields: (keyof Stored<T>)[];
  /** The column list, in the order of the field map. */
  readonly columns: string;

  constructor(
    /** Unqualified: the search path names the tenant's schema. */
    readonly name: string,
    private readonly columnOf: ColumnOf<T>,
  ) {
    this.fields = Object.keys(columnOf) as (keyof Stored<T>)[];
    this.columns = this.fields.map((field) => columnOf[field]).join(", ");
  }

  /** The row as an entity of the tenant whose schema it came from. */
  toEntity(row: Record<string, unknown>, tenantId: string): T {
    const entity: Record<string, unknown> = { tenantId };
    for (const field of this.fields) entity[field as string] = row[this.columnOf[field]];
    return entity as T;
  }

  /** INSERT of every column; a row that hits the unique `conflict` columns is left out and nothing happens. */
  insert(entity: T, conflict: string): { text: string; values: unknown[] } {
    const placeholders = this.fields.map((_, index) => `$${index + 1}`).join(", ");
    return {
      text: `INSERT INTO ${this.name} (${this.columns}) VALUES (${placeholders}) ON CONFLICT (${conflict}) DO NOTHING`,
      values: this.fields.map((field) => (entity as Stored<T>)[field]),
    };
  }

  /** UPDATE of the `changeable` fields of the row with the entity's id. */
  update(entity: T, changeable: readonly (keyof Stored<T>)[]): { text: string; values: unknown[] } {
    const assignments = changeable.map((field, index) => `${this.columnOf[field]} = $${index + 2}`).join(", ");
    return {
      text: `UPDATE ${this.name} SET ${assignments} WHERE id = $1`,
      values: [entity.id, ...changeable.map((field) => (entity as Stored<T>)[field])],
    };
  }
}
