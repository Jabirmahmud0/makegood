import path from "node:path";
import { fileURLToPath } from "node:url";
import { type PgDatabase, type PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolConfig } from "pg";
import { schema } from "./schema.js";

/** Common PostgreSQL Drizzle database interface shared by node-postgres, PGlite, and transactions. */
export type MakegoodDb = PgDatabase<PgQueryResultHKT, typeof schema>;
export type PostgresDb = NodePgDatabase<typeof schema>;

export const MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../drizzle",
);

export interface PostgresConnection {
  readonly pool: Pool;
  readonly db: PostgresDb;
  close(): Promise<void>;
}

/**
 * Connects Drizzle ORM to a PostgreSQL database using node-postgres (`pg`).
 */
export function createPostgresConnection(config: string | PoolConfig): PostgresConnection {
  const pool =
    typeof config === "string" ? new Pool({ connectionString: config }) : new Pool(config);
  const db = drizzlePg(pool, { schema });
  return {
    pool,
    db,
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

/**
 * Applies all generated Drizzle SQL migrations to a PostgreSQL database.
 */
export async function migratePostgresDatabase(
  db: PostgresDb,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> {
  await migratePg(db, { migrationsFolder });
}
