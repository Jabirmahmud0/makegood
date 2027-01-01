import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_FOLDER } from "./client.js";
import { schema } from "./schema.js";

export type PgliteDb = PgliteDatabase<typeof schema>;

export interface TestDatabase {
  readonly client: PGlite;
  readonly db: PgliteDb;
  close(): Promise<void>;
}

/**
 * Spins up an isolated, in-memory WebAssembly PostgreSQL (PGlite) database
 * and applies the real Drizzle SQL migrations from `packages/db/drizzle/`.
 */
export async function createTestDatabase(
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<TestDatabase> {
  const client = new PGlite();
  const db = drizzlePglite(client, { schema });
  await migratePglite(db, { migrationsFolder });

  return {
    client,
    db,
    async close(): Promise<void> {
      await client.close();
    },
  };
}
