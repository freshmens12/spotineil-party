import { Pool, type QueryResultRow } from "pg";

/**
 * One Postgres pool for this long-lived process. The schema is owned by
 * spotineil-web (`migrate()` in its src/lib/db.ts); this service only reads
 * and writes the party tables, so it never creates or alters tables.
 */
const PARTY_TABLES = [
  "users",
  "devices",
  "shared_playlists",
  "party_rooms",
  "party_queue",
  "party_members",
  "party_messages",
  "party_requests",
  "banned_devices",
  "banned_emails",
] as const;

let pool: Pool | undefined;

function makePool(): Pool {
  const connectionString = process.env.DATABASE_URL ?? "";
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set. Copy .env.example to .env and add the Postgres connection string.");
  }
  const local = /localhost|127\.0\.0\.1/.test(connectionString);
  const created = new Pool({
    connectionString,
    // Render free is small and Supabase pooling is cheap: five connections is plenty.
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    ssl: local ? undefined : { rejectUnauthorized: false },
  });
  created.on("error", (err) => {
    console.error("postgres pool error:", err);
  });
  return created;
}

export function getPool(): Pool {
  if (!pool) pool = makePool();
  return pool;
}

export async function closePool(): Promise<void> {
  if (!pool) return;
  const current = pool;
  pool = undefined;
  await current.end().catch(() => undefined);
}

/** ISO timestamp for now. All times in the database are UTC ISO strings. */
export const nowIso = () => new Date().toISOString();

export const id = () => crypto.randomUUID();

/** All rows of a query. */
export async function rows<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await getPool().query<T>(sql, params);
  return r.rows;
}

/** The first row, or undefined. */
export async function row<T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  const all = await rows<T>(sql, params);
  return all[0];
}

/** Runs a statement and returns the number of changed rows. */
export async function run(sql: string, params: unknown[] = []): Promise<number> {
  const r = await getPool().query(sql, params);
  return r.rowCount ?? 0;
}

/** Runs several statements in one transaction. */
export async function transaction<T>(fn: (c: { query: (sql: string, params?: unknown[]) => Promise<number> }) => Promise<T>) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn({
      query: async (sql: string, params: unknown[] = []) => {
        const r = await client.query(sql, params);
        return r.rowCount ?? 0;
      },
    });
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** The party-owned tables that exist, for the startup sanity log. Read-only. */
export async function findPartyTables(): Promise<string[]> {
  const found = await rows<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY table_name",
    [[...PARTY_TABLES]],
  );
  return found.map((r) => r.table_name);
}

export const REQUIRED_PARTY_TABLES = PARTY_TABLES;
