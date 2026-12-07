import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export function getDb(d1: D1Database) {
  return drizzle(d1, { schema });
}

export type Db = ReturnType<typeof getDb>;
export { schema };

/**
 * SQL: `column` is one of `values`, bound as a single JSON array. D1 allows
 * only 100 bound values in a statement, which a list of 100 IDs and the rest
 * of the query would run past (inArray binds each one).
 */
export function inJsonList(column: SQLWrapper, values: readonly string[]) {
  return sql`${column} in (select value from json_each(${JSON.stringify(values)}))`;
}

/**
 * Runs raw statements as one D1 batch, a single transaction, and returns
 * each one's rows. drizzle's own batch only takes its query builders.
 */
export async function batchSql(d1: D1Database, statements: SQL[]): Promise<unknown[][]> {
  const db = getDb(d1);
  const results = await d1.batch(
    statements.map((statement) => {
      const query = db.all(statement).getQuery();
      return d1.prepare(query.sql).bind(...query.params);
    }),
  );
  return results.map((result) => result.results);
}
