import { existsSync } from "node:fs";
import path from "node:path";
import {
  createPostgresConnection,
  MIGRATIONS_FOLDER,
  migratePostgresDatabase,
  type MakegoodDb,
} from "@makegood/db";
import { createTestDatabase } from "@makegood/db/test-db";

const WEB_DB_SYMBOL = Symbol.for("makegood.webDatabaseHandle");
const WEB_DB_OVERRIDE_SYMBOL = Symbol.for("makegood.webDatabaseTestOverride");

interface WebDatabaseState {
  readonly db: MakegoodDb;
  readonly isLocalDemo: boolean;
}

interface GlobalWithWebDb {
  [WEB_DB_SYMBOL]?: Promise<WebDatabaseState>;
  [WEB_DB_OVERRIDE_SYMBOL]?: MakegoodDb | null;
}

/**
 * Resolves the Drizzle SQL migrations folder reliably whether invoked from `apps/web`
 * (Next.js dev/build) or the monorepo root (Vitest).
 */
export function resolveMigrationsFolder(): string {
  const candidates = [
    path.resolve(process.cwd(), "../../packages/db/drizzle"),
    path.resolve(process.cwd(), "packages/db/drizzle"),
    MIGRATIONS_FOLDER,
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "meta", "_journal.json"))) {
      return candidate;
    }
  }
  return MIGRATIONS_FOLDER;
}

async function initWebDatabase(): Promise<WebDatabaseState> {
  const migrationsFolder = resolveMigrationsFolder();
  const databaseUrl = process.env["DATABASE_URL"]?.trim() ?? "";

  if (databaseUrl.length > 0) {
    const conn = createPostgresConnection(databaseUrl);
    await migratePostgresDatabase(conn.db, migrationsFolder);
    return { db: conn.db, isLocalDemo: false };
  }

  // PRD Goal G5: run real PostgreSQL (PGlite WASM) with real Drizzle migrations locally
  // so anyone can run the full dashboard without Docker or a separate Postgres install.
  const localPg = await createTestDatabase(migrationsFolder);
  return { db: localPg.db, isLocalDemo: true };
}

/**
 * Test hook to inject an isolated PGlite database into route handlers without mutating env vars.
 */
export function setWebDatabaseOverride(db: MakegoodDb | null): void {
  const globalStore = globalThis as GlobalWithWebDb;
  globalStore[WEB_DB_OVERRIDE_SYMBOL] = db;
}

/**
 * Returns the shared PostgreSQL database connection for the web app.
 * Stored on `globalThis` so Next.js Turbopack route handlers and Server Components share one handle.
 */
export async function getWebDatabase(): Promise<WebDatabaseState> {
  const globalStore = globalThis as GlobalWithWebDb;
  const override = globalStore[WEB_DB_OVERRIDE_SYMBOL];
  if (override !== undefined && override !== null) {
    return { db: override, isLocalDemo: false };
  }

  if (globalStore[WEB_DB_SYMBOL] === undefined) {
    globalStore[WEB_DB_SYMBOL] = initWebDatabase();
  }
  return globalStore[WEB_DB_SYMBOL];
}
