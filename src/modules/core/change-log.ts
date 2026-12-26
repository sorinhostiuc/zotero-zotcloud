import { ChangeEvent } from "./types";
import { logError } from "../utils/logger";

/**
 * The change log of 0.1.11 / 0.1.12-rc.1, a table in zotero.sqlite. It is only
 * read, once, to find unsent edits after an upgrade (see replica.ts); new
 * edits are kept in sync-store.ts.
 */
export class ChangeLog {
  private static TABLE = "zotcloudChangeLog";

  private static async exists(): Promise<boolean> {
    const rows = await Zotero.DB.queryAsync(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [this.TABLE]);
    return !!rows?.length;
  }

  /** Time of the last logged edit, 0 if there is none. */
  static async newestTimestamp(): Promise<number> {
    if (!await this.exists()) return 0;
    const rows = await Zotero.DB.queryAsync(`SELECT MAX(timestamp) AS newest FROM ${this.TABLE}`);
    return Number(rows?.[0]?.newest) || 0;
  }

  static async all(): Promise<ChangeEvent[]> {
    if (!await this.exists()) return [];
    const rows = await Zotero.DB.queryAsync(`SELECT * FROM ${this.TABLE} ORDER BY timestamp, rowid`);
    const events: ChangeEvent[] = [];
    for (const row of rows || []) {
      try {
        events.push({
          id: row.id,
          deviceId: row.deviceId,
          timestamp: row.timestamp,
          vectorClock: JSON.parse(row.vectorClock),
          type: row.type,
          entityType: row.entityType,
          entityKey: row.entityKey,
          libraryID: row.libraryID,
          data: JSON.parse(row.data),
        });
      } catch (err) {
        logError("Unreadable change log row skipped", err);
      }
    }
    return events;
  }
}
