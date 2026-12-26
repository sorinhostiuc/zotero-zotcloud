import { query } from "./store";
import { retryDelay } from "./pending-downloads";

/**
 * Persistent queue of attachment files that still have to be uploaded. A row
 * is removed only after the file was verified in the cloud AND listed in the
 * attachment manifest, so quitting or crashing at any point continues here.
 */
export interface PendingUpload {
  connection: string;
  libraryID: number;
  itemKey: string;
  /** Content of the last attempt. */
  hash: string | null;
  /** sending: cloudPath may hold part of it. sent: verified there, not listed yet. */
  state: "queued" | "sending" | "sent";
  cloudPath: string | null;
  attempts: number;
  nextAttempt: number;
  lastError: string | null;
  /** Repeating it cannot help: wait for the user or for a new version of the file. */
  permanent: boolean;
  /** Tell the other devices once it is there: their copy of the event is older. */
  announce: boolean;
}

const KEY = "connection = ? AND libraryID = ? AND itemKey = ?";
const keyOf = (e: PendingUpload) => [e.connection, e.libraryID, e.itemKey];

export class PendingUploads {
  /** Queue a file. Queuing it again keeps its state and retry schedule. */
  static async add(connection: string, libraryID: number, itemKey: string, announce = false): Promise<void> {
    await query(
      "INSERT OR IGNORE INTO pendingUploads (connection, libraryID, itemKey, announce) VALUES (?, ?, ?, ?)",
      [connection, libraryID, itemKey, announce ? 1 : 0],
    );
  }

  /** The file has new content: whatever stopped the previous version no longer counts. */
  static async contentChanged(libraryID: number, itemKey: string): Promise<void> {
    await query(
      "UPDATE pendingUploads SET attempts = 0, nextAttempt = 0, permanent = 0 WHERE libraryID = ? AND itemKey = ?",
      [libraryID, itemKey],
    );
  }

  static async get(connection: string, libraryID: number, itemKey: string): Promise<PendingUpload | null> {
    const rows = await query(`SELECT * FROM pendingUploads WHERE ${KEY}`, [connection, libraryID, itemKey]);
    return rows.length ? toRecord(rows[0]) : null;
  }

  static async all(connection: string): Promise<PendingUpload[]> {
    return (await query(
      "SELECT * FROM pendingUploads WHERE connection = ? ORDER BY attempts, rowid", [connection],
    )).map(toRecord);
  }

  /** Files to upload now; `force` (Retry failed) ignores the schedule. */
  static async due(connection: string, force: boolean): Promise<PendingUpload[]> {
    const now = Date.now();
    return (await this.all(connection)).filter(e => force || (!e.permanent && e.nextAttempt <= now));
  }

  static async withErrors(): Promise<PendingUpload[]> {
    return (await query("SELECT * FROM pendingUploads WHERE lastError IS NOT NULL")).map(toRecord);
  }

  static async mark(
    entry: PendingUpload, state: PendingUpload["state"], hash: string, cloudPath: string | null,
  ): Promise<void> {
    Object.assign(entry, { state, hash, cloudPath });
    await query(`UPDATE pendingUploads SET state = ?, hash = ?, cloudPath = ? WHERE ${KEY}`,
      [state, hash, cloudPath, ...keyOf(entry)]);
  }

  static async postpone(
    entry: PendingUpload, error: string, options: { permanent?: boolean; retryAfterMs?: number } = {},
  ): Promise<void> {
    await query(
      `UPDATE pendingUploads SET attempts = attempts + 1, nextAttempt = ?, lastError = ?, permanent = ?, announce = 1
       WHERE ${KEY}`,
      [Date.now() + Math.max(retryDelay(entry.attempts), options.retryAfterMs || 0), error,
        options.permanent ? 1 : 0, ...keyOf(entry)],
    );
  }

  /** The user deleted the cloud data: files go there again only with Push, Force or a change. */
  static async forgetConnection(connection: string): Promise<void> {
    await query("DELETE FROM pendingUploads WHERE connection = ?", [connection]);
  }

  static async remove(entry: PendingUpload): Promise<void> {
    await query(`DELETE FROM pendingUploads WHERE ${KEY}`, keyOf(entry));
  }
}

function toRecord(row: any): PendingUpload {
  return {
    connection: row.connection,
    libraryID: row.libraryID,
    itemKey: row.itemKey,
    hash: row.hash,
    state: row.state,
    cloudPath: row.cloudPath,
    attempts: row.attempts,
    nextAttempt: row.nextAttempt,
    lastError: row.lastError,
    permanent: !!row.permanent,
    announce: !!row.announce,
  };
}
