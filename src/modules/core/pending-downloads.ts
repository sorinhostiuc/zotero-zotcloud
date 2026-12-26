/**
 * Persistent queue of attachment files that still have to be downloaded.
 *
 * Metadata is applied first and files follow in the background, so the queue
 * must survive cancelling, quitting and crashes: a snapshot is applied only
 * once and would not list the missing files again.
 */

export interface PendingDownload {
  provider: string;
  libraryID: number;
  itemKey: string;
  hash: string;
  attempts: number;
  lastError: string | null;
}

const TABLE = "zotcloudPendingDownloads";
const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 24 * 60 * 60 * 1000;
/** A file another device is still uploading is looked for more often. */
const NOT_THERE_YET_MAX_MS = 30 * 60 * 1000;
/** "Not before the user asks": later than any date, still an exact number. */
const NEVER = 8.64e15;

/** 5 min, 10 min, ... 24 h, each up to 20% shorter or longer so that devices spread out. */
export function retryDelay(attempts: number, max = RETRY_MAX_MS): number {
  return Math.round(Math.min(RETRY_BASE_MS * 2 ** Math.min(attempts, 20), max) * (0.8 + 0.4 * Math.random()));
}

export class PendingDownloads {
  private static initialized = false;

  static async init(): Promise<void> {
    if (this.initialized) return;
    await Zotero.DB.queryAsync(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        provider TEXT NOT NULL,
        libraryID INTEGER NOT NULL,
        itemKey TEXT NOT NULL,
        hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        nextAttempt INTEGER NOT NULL DEFAULT 0,
        lastError TEXT,
        PRIMARY KEY (provider, libraryID, itemKey)
      )
    `);
    this.initialized = true;
  }

  /** Hash queued for this file, if any. */
  static async queuedHash(provider: string, libraryID: number, itemKey: string): Promise<string | null> {
    await this.init();
    const rows = await Zotero.DB.queryAsync(
      `SELECT hash FROM ${TABLE} WHERE provider = ? AND libraryID = ? AND itemKey = ?`,
      [provider, libraryID, itemKey],
    );
    return rows?.[0]?.hash ?? null;
  }

  /** Queue a file. Re-queuing the same content keeps its retry schedule. */
  static async add(provider: string, libraryID: number, itemKey: string, hash: string): Promise<void> {
    if (await this.queuedHash(provider, libraryID, itemKey) === hash) return;
    await Zotero.DB.queryAsync(
      `INSERT OR REPLACE INTO ${TABLE} (provider, libraryID, itemKey, hash) VALUES (?, ?, ?, ?)`,
      [provider, libraryID, itemKey, hash],
    );
  }

  /** Files ready to download now; `force` ignores the retry schedule. */
  static async due(provider: string, force: boolean): Promise<PendingDownload[]> {
    await this.init();
    return this.toRecords(await Zotero.DB.queryAsync(
      `SELECT * FROM ${TABLE} WHERE provider = ? AND nextAttempt <= ? ORDER BY attempts, rowid`,
      [provider, force ? Number.MAX_SAFE_INTEGER : Date.now()],
    ));
  }

  static async all(provider: string): Promise<PendingDownload[]> {
    return this.due(provider, true);
  }

  /** The cloud data of this connection was deleted: nothing is coming any more. */
  static async forgetProvider(provider: string): Promise<void> {
    await this.init();
    await Zotero.DB.queryAsync(`DELETE FROM ${TABLE} WHERE provider = ?`, [provider]);
  }

  static async withErrors(): Promise<PendingDownload[]> {
    await this.init();
    return this.toRecords(await Zotero.DB.queryAsync(
      `SELECT * FROM ${TABLE} WHERE lastError IS NOT NULL`,
    ));
  }

  /**
   * Reschedule with growing delays. A null error means "not in the cloud yet".
   * permanent: repeating it cannot help, so it waits for Retry failed.
   */
  static async postpone(
    entry: PendingDownload, error: string | null, options: { permanent?: boolean; retryAfterMs?: number } = {},
  ): Promise<void> {
    const delay = Math.max(
      retryDelay(entry.attempts, error === null ? NOT_THERE_YET_MAX_MS : RETRY_MAX_MS), options.retryAfterMs || 0,
    );
    await Zotero.DB.queryAsync(
      `UPDATE ${TABLE} SET attempts = attempts + 1, nextAttempt = ?, lastError = ?
       WHERE provider = ? AND libraryID = ? AND itemKey = ? AND hash = ?`,
      [options.permanent ? NEVER : Date.now() + delay, error, entry.provider, entry.libraryID, entry.itemKey, entry.hash],
    );
  }

  static async remove(entry: PendingDownload): Promise<void> {
    await Zotero.DB.queryAsync(
      `DELETE FROM ${TABLE} WHERE provider = ? AND libraryID = ? AND itemKey = ? AND hash = ?`,
      [entry.provider, entry.libraryID, entry.itemKey, entry.hash],
    );
  }

  private static toRecords(rows: any[] | undefined): PendingDownload[] {
    return (rows || []).map((row: any) => ({
      provider: row.provider,
      libraryID: row.libraryID,
      itemKey: row.itemKey,
      hash: row.hash,
      attempts: row.attempts,
      lastError: row.lastError,
    }));
  }
}
