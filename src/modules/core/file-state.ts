import { query, transaction } from "./store";
import { computeFileHash } from "../crypto/hashing";
import { generateUUID } from "../utils/uuid";

/** What this computer knows about attachment files: their content and what was synced. */

export interface LocalFile {
  path: string;
  hash: string;
  size: number;
  mtime: number;
}

export interface SyncedFile {
  hash: string;
  /** local: this content was put here by the user. remote: it came from the cloud. */
  origin: "local" | "remote";
}

export interface FileConflict {
  id: string;
  connection: string;
  libraryID: number;
  itemKey: string;
  localHash: string;
  remoteHash: string;
  createdAt: number;
}

export class FileChangedError extends Error {
  constructor(path: string) {
    super(`The file changed while it was being read: ${path}`);
    this.name = "FileChangedError";
  }
}

export async function statFile(path: string): Promise<{ size: number; mtime: number }> {
  const stat = await IOUtils.stat(path);
  return { size: stat.size ?? 0, mtime: Math.floor(Number(stat.lastModified) || 0) };
}

/** The file of an attachment, or null if it is not on this computer now. */
export async function existingPath(item: any): Promise<string | null> {
  try {
    const path = await item.getFilePathAsync();
    return path && await IOUtils.exists(path) ? path : null;
  } catch {
    return null;
  }
}

export class FileState {
  static async local(libraryID: number, itemKey: string): Promise<Omit<LocalFile, "path"> | null> {
    const rows = await query(
      "SELECT hash, size, mtime FROM localFiles WHERE libraryID = ? AND itemKey = ?", [libraryID, itemKey],
    );
    return rows.length ? { hash: rows[0].hash, size: rows[0].size, mtime: rows[0].mtime } : null;
  }

  static async allLocal(libraryID: number): Promise<Map<string, Omit<LocalFile, "path">>> {
    const rows = await query("SELECT * FROM localFiles WHERE libraryID = ?", [libraryID]);
    return new Map(rows.map(r => [r.itemKey, { hash: r.hash, size: r.size, mtime: r.mtime }]));
  }

  static async setLocal(libraryID: number, itemKey: string, file: Omit<LocalFile, "path">): Promise<void> {
    await query(
      "INSERT OR REPLACE INTO localFiles (libraryID, itemKey, hash, size, mtime) VALUES (?, ?, ?, ?, ?)",
      [libraryID, itemKey, file.hash, file.size, file.mtime],
    );
  }

  /** Hash a file, reusing the known hash while its size and time are unchanged. */
  static async read(libraryID: number, itemKey: string, path: string): Promise<LocalFile> {
    const before = await statFile(path);
    const known = await this.local(libraryID, itemKey);
    if (known && known.size === before.size && known.mtime === before.mtime) return { path, ...known };
    const hash = await computeFileHash(path);
    const after = await statFile(path);
    if (after.size !== before.size || after.mtime !== before.mtime) throw new FileChangedError(path);
    return { path, hash, ...after };
  }

  static async synced(connection: string, libraryID: number, itemKey: string): Promise<SyncedFile | null> {
    const rows = await query(
      "SELECT hash, origin FROM syncedFiles WHERE connection = ? AND libraryID = ? AND itemKey = ?",
      [connection, libraryID, itemKey],
    );
    return rows.length ? { hash: rows[0].hash, origin: rows[0].origin } : null;
  }

  static async allSynced(connection: string, libraryID: number): Promise<Map<string, SyncedFile>> {
    const rows = await query(
      "SELECT * FROM syncedFiles WHERE connection = ? AND libraryID = ?", [connection, libraryID],
    );
    return new Map(rows.map(r => [r.itemKey, { hash: r.hash, origin: r.origin }]));
  }

  static async setSynced(connection: string, libraryID: number, itemKey: string, file: SyncedFile): Promise<void> {
    await query(
      "INSERT OR REPLACE INTO syncedFiles (connection, libraryID, itemKey, hash, origin) VALUES (?, ?, ?, ?, ?)",
      [connection, libraryID, itemKey, file.hash, file.origin],
    );
  }

  /**
   * The cloud does not have the content that was uploaded for this item, so the
   * file has to go there again. Not if it was edited since: it is uploaded
   * anyway, and only this row tells the other devices which content it replaces.
   */
  static async forgetSynced(connection: string, libraryID: number, itemKey: string, hash: string): Promise<void> {
    const item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
    const path = item ? await existingPath(item) : null;
    try {
      if (path && (await this.read(libraryID, itemKey, path)).hash !== hash) return;
    } catch { return; } // being written now, or unreadable: nothing is known
    await query("DELETE FROM syncedFiles WHERE connection = ? AND libraryID = ? AND itemKey = ?",
      [connection, libraryID, itemKey]);
  }

  /** The same for every item with this content. */
  static async forgetHash(connection: string, hash: string): Promise<void> {
    const rows = await query("SELECT libraryID, itemKey FROM syncedFiles WHERE connection = ? AND hash = ?", [connection, hash]);
    for (const { libraryID, itemKey } of rows) await this.forgetSynced(connection, libraryID, itemKey, hash);
  }

  // --- Conflicts: both versions exist, one here and one in the cloud ---

  static async addConflict(c: Omit<FileConflict, "id" | "createdAt">): Promise<void> {
    const same = (await this.conflicts()).filter(o =>
      o.connection === c.connection && o.libraryID === c.libraryID && o.itemKey === c.itemKey);
    if (same.some(o => o.localHash === c.localHash && o.remoteHash === c.remoteHash)) return;
    await transaction(async () => {
      for (const old of same) await this.removeConflict(old.id);
      await query("INSERT INTO fileConflicts VALUES (?, ?, ?, ?, ?, ?, ?)",
        [generateUUID(), c.connection, c.libraryID, c.itemKey, c.localHash, c.remoteHash, Date.now()]);
    });
  }

  static async conflicts(): Promise<FileConflict[]> {
    return (await query("SELECT * FROM fileConflicts ORDER BY createdAt")).map(r => ({
      id: r.id, connection: r.connection, libraryID: r.libraryID, itemKey: r.itemKey,
      localHash: r.localHash, remoteHash: r.remoteHash, createdAt: r.createdAt,
    }));
  }

  static async removeConflict(id: string): Promise<void> {
    await query("DELETE FROM fileConflicts WHERE id = ?", [id]);
  }
}
