import { logError } from "../utils/logger";

/**
 * ZotCloud's own database, zotcloud.sqlite in the Zotero data directory: queues,
 * the last synced versions of the library, the state of synced files, conflicts
 * and the operation journal. The user's zotero.sqlite is not touched.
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
  // Files that still have to be uploaded. state: queued | sending | sent.
  `CREATE TABLE IF NOT EXISTS pendingUploads (
     connection TEXT NOT NULL, libraryID INTEGER NOT NULL, itemKey TEXT NOT NULL,
     hash TEXT, state TEXT NOT NULL DEFAULT 'queued', cloudPath TEXT,
     attempts INTEGER NOT NULL DEFAULT 0, nextAttempt INTEGER NOT NULL DEFAULT 0,
     lastError TEXT, permanent INTEGER NOT NULL DEFAULT 0, announce INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (connection, libraryID, itemKey))`,
  // Last content seen on this computer, to notice files changed outside Zotero.
  `CREATE TABLE IF NOT EXISTS localFiles (
     libraryID INTEGER NOT NULL, itemKey TEXT NOT NULL,
     hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
     PRIMARY KEY (libraryID, itemKey))`,
  // Content of each file at its last sync with one connection.
  `CREATE TABLE IF NOT EXISTS syncedFiles (
     connection TEXT NOT NULL, libraryID INTEGER NOT NULL, itemKey TEXT NOT NULL,
     hash TEXT NOT NULL, origin TEXT NOT NULL,
     PRIMARY KEY (connection, libraryID, itemKey))`,
  // Entries seen in the cloud's attachment manifest; 0.1.11 can erase them there.
  `CREATE TABLE IF NOT EXISTS seenEntries (
     connection TEXT NOT NULL, hash TEXT NOT NULL, entry TEXT NOT NULL,
     PRIMARY KEY (connection, hash))`,
  `CREATE TABLE IF NOT EXISTS fileConflicts (
     id TEXT PRIMARY KEY, connection TEXT NOT NULL, libraryID INTEGER NOT NULL,
     itemKey TEXT NOT NULL, localHash TEXT NOT NULL, remoteHash TEXT NOT NULL,
     createdAt INTEGER NOT NULL)`,
  // When this computer first saw a removal mark, by its own clock and the service's.
  `CREATE TABLE IF NOT EXISTS cleanupMarks (
     connection TEXT NOT NULL, mark TEXT NOT NULL,
     localTime INTEGER NOT NULL, serverTime INTEGER NOT NULL,
     PRIMARY KEY (connection, mark))`,
  // Both clocks at the last look, to notice one that goes backwards.
  `CREATE TABLE IF NOT EXISTS cleanupClock (
     connection TEXT PRIMARY KEY, localTime INTEGER NOT NULL, serverTime INTEGER NOT NULL)`,
  // Push, cleanup and delete: what was planned and how far it got.
  `CREATE TABLE IF NOT EXISTS operations (
     id TEXT PRIMARY KEY, kind TEXT NOT NULL, connection TEXT NOT NULL,
     phase TEXT NOT NULL, data TEXT NOT NULL,
     startedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)`,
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
  if (closed) return Promise.reject(new Error("zotcloud.sqlite is closed"));
  if (!opening) {
    const attempt = open();
    opening = attempt;
    attempt.catch(() => { if (opening === attempt) opening = null; }); // e.g. still locked: try again
  }
  return opening;
}

/** Run one statement. Rows come back as Zotero returns them. */
export async function query(sql: string, params: any[] = []): Promise<any[]> {
  return (await (await store()).queryAsync(sql, params)) || [];
}

/** All or nothing. Use query() inside. */
export async function transaction<T>(body: () => Promise<T>): Promise<T> {
  return (await store()).executeTransaction(body);
}

/** The add-on is being disabled or replaced; the next copy opens the file itself. */
export async function closeStore(final = false): Promise<void> {
  closed = final;
  const current = opening;
  opening = null;
  try {
    await (await current)?.closeDatabase(true);
  } catch (err) {
    logError("Could not close zotcloud.sqlite", err);
  }
}
