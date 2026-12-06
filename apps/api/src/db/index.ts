import { type SQLWrapper, sql } from "drizzle-orm";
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
