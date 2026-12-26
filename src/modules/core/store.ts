import { logError } from "../utils/logger";

/**
 * ZotCloud's own database, zotcloud.sqlite in the Zotero data directory. The
 * user's zotero.sqlite is not touched. One connection for the whole add-on:
 * lot FILES adds its tables to this list.
 */
export const STORE_SCHEMA = [
  // Last known version of every item, collection and saved search.
  `CREATE TABLE IF NOT EXISTS entity (
     id TEXT PRIMARY KEY, rev INTEGER NOT NULL, waiting INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS entity_waiting ON entity (waiting) WHERE waiting = 1",
  // What each connection still has to receive.
  "CREATE TABLE IF NOT EXISTS outbox (conn TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (conn, id))",
  // Files of each connection that are already in the library.
  "CREATE TABLE IF NOT EXISTS applied (conn TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (conn, name))",
  `CREATE TABLE IF NOT EXISTS conflict (
     id TEXT PRIMARY KEY, entity TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS conflict_entity ON conflict (entity, status)",
  "CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
];

let opening: Promise<any> | null = null;
let closed = false;

async function open(): Promise<any> {
  const path = PathUtils.join(Zotero.DataDirectory.dir, "zotcloud.sqlite");
  const db = new (Zotero as any).DBConnection(path);
  // Zotero waits at exit until every database is closed, and an add-on gets no
  // shutdown() call that lets it close one then.
  (Zotero as any).addShutdownListener?.(() => db.closeDatabase(true));
  for (const sql of STORE_SCHEMA) await db.queryAsync(sql);
  return db;
}

export function store(): Promise<any> {
  if (closed) return Promise.reject(new Error("ZotCloud has been stopped"));
  if (!opening) {
    const attempt = open();
    opening = attempt;
    attempt.catch(() => { if (opening === attempt) opening = null; }); // e.g. still locked: try again
  }
  return opening;
}

/** Run one statement. */
export async function query(sql: string, params: any[] = []): Promise<any[]> {
  return (await (await store()).queryAsync(sql, params)) || [];
}

/** All or nothing. Use query() inside. */
export async function transaction<T>(body: () => Promise<T>): Promise<T> {
  return (await store()).executeTransaction(body);
}

/** The add-on is being disabled or replaced; the next copy opens the file itself. */
export async function closeStore(): Promise<void> {
  closed = true; // a sync that is still winding down must not open it again
  const current = opening;
  opening = null;
  try {
    await (await current)?.closeDatabase(true);
  } catch (err) {
    logError("Could not close zotcloud.sqlite", err);
  }
}
