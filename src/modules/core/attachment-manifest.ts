import { CloudProvider } from "../providers/provider";
import { ConflictError, NotFoundError } from "../utils/errors";
import { safeRelative } from "../utils/remote-path";
import { log } from "../utils/logger";
import { query, transaction } from "./store";
import { FileState } from "./file-state";
import { PendingUploads } from "./pending-uploads";
import { FileMetadata } from "./types";

/**
 * attachments/_manifest.json: which file belongs to which item. Every device
 * writes it, so it is always read again, changed and written back only if
 * nobody else wrote in between.
 *
 * 0.1.11 writes back a copy it read long ago and so erases the entries of
 * other devices. Entries seen here are remembered; one that disappears while
 * its file is still in the cloud is added again.
 */

export interface CompanionFile {
  name: string;
  hash: string;
  size: number;
}

export interface ManifestEntry {
  originalName: string;
  size: number;
  uploadedBy: string;
  uploadedAt: string;
  extension: string;
  /** Human-readable cloud path (relative to cloudFolder) when file organization is enabled */
  cloudPath?: string;
  /** Zotero item key that owns this attachment (primary; kept for back-compat) */
  itemKey?: string;
  /** ALL item keys that reference this file. */
  itemKeys?: string[];
  /** Parent item key (the reference this attachment belongs to) */
  parentItemKey?: string;

  // Added after 0.1.11, which keeps them but does not read them:

  /** No item uses the file any more. The file itself stays until an explicit cleanup. */
  removedAt?: string;
  removedBy?: string;
  /** Per item: the older contents this one replaced, newest first. */
  supersedes?: Record<string, string[]>;
  /** Per item: the other files of a web page snapshot. */
  companions?: Record<string, CompanionFile[]>;
  /** The file is being moved here; after a crash it is at one of the two paths. */
  movingTo?: string;
  /** The device that moves it, and that tries again after a failure. */
  movingBy?: string;
  /**
   * Set by a cleanup: the file may be removed when this is old enough (see
   * cloud-plan.ts). Whoever needs the content of a marked entry must not count
   * on the file that is there, but uploads its own copy under another name.
   */
  cleanupAt?: string;
  cleanupBy?: string;
  /** Other copies of the same content, left by a move or a second upload, with the time. */
  oldPaths?: Record<string, string>;
}

export interface AttachmentManifest {
  /** hash → file entry */
  files: Record<string, ManifestEntry>;
  /** Files erased by an explicit cleanup (added after 0.1.11). */
  purged?: Record<string, { name: string; at: string; by: string }>;
}

export const MANIFEST_PATH = "attachments/_manifest.json";
const COMPANIONS_DIR = "attachments/_companions";
const MAX_WRITE_ATTEMPTS = 6;

export function ownersOf(entry: ManifestEntry): string[] {
  return Array.from(new Set([...(entry.itemKeys || []), ...(entry.itemKey ? [entry.itemKey] : [])]));
}

/** Path of an entry's file relative to the cloud folder. Throws if the manifest points outside it. */
export function entryPath(hash: string, entry: ManifestEntry): string {
  const path = safeRelative(entry.cloudPath || `attachments/${hash}${entry.extension || ""}`);
  if (!path.startsWith("attachments/") || path === MANIFEST_PATH) {
    throw new Error(`Unsafe path in the cloud data: ${JSON.stringify(path)}`);
  }
  return path;
}

export function isMarked(entry: ManifestEntry): boolean {
  return !!(entry.removedAt || entry.cleanupAt);
}

/** Every path that may hold the content of the entry; unsafe ones are left out. */
export function allPaths(hash: string, entry: ManifestEntry): string[] {
  const paths: string[] = [];
  for (const read of [
    () => entryPath(hash, entry),
    ...[entry.movingTo, ...Object.keys(entry.oldPaths || {})].filter(Boolean)
      .map(cloudPath => () => entryPath(hash, { ...entry, cloudPath })),
  ]) {
    try {
      const path = read();
      if (!paths.includes(path)) paths.push(path);
    } catch { /* not a path of ours */ }
  }
  return paths;
}

/** The entry's file is at `path` now. The former one stays known until it is removed. */
export function setPath(hash: string, entry: ManifestEntry, path: string): void {
  const former = entryPath(hash, entry);
  endMove(entry, path);
  if (former === path) return;
  entry.cloudPath = path;
  entry.oldPaths = { ...entry.oldPaths, [former]: new Date().toISOString() };
  delete entry.oldPaths[path];
}

/** The file does not go to `movingTo`, or is there now. Whatever a copy left at another path stays known. */
export function endMove(entry: ManifestEntry, path = ""): void {
  const { movingTo } = entry;
  delete entry.movingTo;
  delete entry.movingBy;
  if (movingTo && movingTo !== path) {
    entry.oldPaths = { ...entry.oldPaths, [movingTo]: new Date().toISOString() };
  }
}

export function dropOldPath(entry: ManifestEntry | undefined, path: string): boolean {
  if (!entry?.oldPaths?.[path]) return false;
  delete entry.oldPaths[path];
  if (!Object.keys(entry.oldPaths).length) delete entry.oldPaths;
  return true;
}

export function companionPath(hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Unsafe path in the cloud data: invalid companion file");
  return `${COMPANIONS_DIR}/${hash}`;
}

/** Many servers treat names that differ only in case, or in how accents are encoded, as one. */
export function samePathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export function addOwner(entry: ManifestEntry, itemKey: string): boolean {
  let changed = false;
  if (!ownersOf(entry).includes(itemKey)) {
    entry.itemKeys = [...ownersOf(entry), itemKey];
    changed = true;
  }
  if (!entry.itemKey) { entry.itemKey = itemKey; changed = true; }
  if (isMarked(entry)) {
    // Somebody uses it again; owners listed while it was removed are gone.
    delete entry.removedAt;
    delete entry.removedBy;
    delete entry.cleanupAt;
    delete entry.cleanupBy;
    changed = true;
  }
  return changed;
}

/** Older contents of the item that `hash` replaced, directly or not. */
export function olderVersions(files: AttachmentManifest["files"], hash: string, itemKey: string): string[] {
  return files[hash]?.supersedes?.[itemKey] || [];
}

/** Record that the item's content `previous` was replaced by `hash`. */
export function recordReplacement(
  files: AttachmentManifest["files"], hash: string, previous: string, itemKey: string,
): void {
  if (hash === previous || !files[hash]) return;
  const chain = [previous, ...olderVersions(files, previous, itemKey), ...olderVersions(files, hash, itemKey)]
    .filter((h, i, all) => h !== hash && all.indexOf(h) === i);
  files[hash].supersedes = { ...files[hash].supersedes, [itemKey]: chain };
  // Going back to an old version makes it the newest: no cycles.
  for (const [other, entry] of Object.entries(files)) {
    const older = entry.supersedes?.[itemKey];
    if (other !== hash && older?.includes(hash)) {
      entry.supersedes![itemKey] = older.filter(h => h !== hash);
    }
  }
}

/** The content the cloud holds for each item now, leaving out replaced and removed ones. */
export function currentVersions(files: AttachmentManifest["files"]): Map<string, string> {
  const newest = new Map<string, string>();
  for (const [hash, entry] of Object.entries(files)) {
    if (entry.removedAt) continue;
    for (const key of ownersOf(entry)) {
      const other = newest.get(key);
      if (!other || olderVersions(files, hash, key).includes(other) || (
        !olderVersions(files, other, key).includes(hash) &&
        (entry.uploadedAt || "") >= (files[other].uploadedAt || "")
      )) newest.set(key, hash);
    }
  }
  return newest;
}

/** Does another content use this path? */
export function isTaken(files: AttachmentManifest["files"], path: string, hash: string): boolean {
  const wanted = samePathKey(path);
  if (wanted === samePathKey(MANIFEST_PATH)) return true;
  return Object.entries(files).some(([other, entry]) =>
    other !== hash && allPaths(other, entry).some(p => samePathKey(p) === wanted));
}

export function parseManifest(data: ArrayBuffer): AttachmentManifest {
  let manifest: any;
  try {
    manifest = JSON.parse(new TextDecoder().decode(data));
  } catch { /* checked below */ }
  if (!manifest || typeof manifest.files !== "object" || !manifest.files || Array.isArray(manifest.files)) {
    // Treating it as empty would erase the list of every file in the cloud.
    throw new Error(`The list of attachments in the cloud (${MANIFEST_PATH}) is damaged; it was not changed`);
  }
  return manifest;
}

export class ManifestStore {
  /** Entries seen earlier, as JSON, loaded from the database once. */
  private seen: Map<string, string> | null = null;

  constructor(
    private provider: CloudProvider,
    private cloudFolder: string,
    private connection: string,
  ) {}

  get path(): string {
    return `${this.cloudFolder}/${MANIFEST_PATH}`;
  }

  /** The manifest as it is in the cloud now. A definite "not found" is an empty one. */
  async readRaw(): Promise<{ manifest: AttachmentManifest; version: string | null; exists: boolean }> {
    let answer;
    try {
      answer = await this.provider.readVersioned(this.path);
    } catch (err) {
      if (err instanceof NotFoundError) return { manifest: { files: {} }, version: null, exists: false };
      throw err;
    }
    return { manifest: parseManifest(answer.data), version: answer.version, exists: true };
  }

  /** Read it; entries another device erased by mistake are put back. */
  async read(): Promise<AttachmentManifest> {
    const { manifest, exists } = await this.readRaw();
    if (!exists) await this.forget();
    if (!exists || !await this.addVanished(manifest)) {
      if (exists) await this.remember(manifest);
      return manifest;
    }
    return this.update(() => false);
  }

  /**
   * Read, change and write back. `change` returns whether it changed anything
   * and may run several times, each time on a fresh copy.
   */
  async update(change: (manifest: AttachmentManifest) => boolean): Promise<AttachmentManifest> {
    for (let attempt = 1; ; attempt++) {
      const { manifest, version, exists } = await this.readRaw();
      const restored = exists && await this.addVanished(manifest);
      if (!change(manifest) && !restored) {
        if (exists) await this.remember(manifest);
        return manifest;
      }
      const text = JSON.stringify(manifest, null, 2);
      try {
        await this.provider.writeVersioned(this.path, text, version);
        // Without a check by the service, somebody can write between its two halves.
        if (!this.provider.atomicVersions) await this.checkWritten(text);
        await this.remember(manifest);
        return manifest;
      } catch (err) {
        if (!(err instanceof ConflictError) || attempt >= MAX_WRITE_ATTEMPTS) throw err;
        log(`Attachment manifest changed by another device, merging again (${attempt})`);
        await new Promise(resolve => setTimeout(resolve, 100 * attempt + Math.random() * 200 * attempt));
      }
    }
  }

  /**
   * The user asked for a new list in place of one that cannot be read, see
   * SyncEngine.rebuildLists(). What was seen earlier and is still in the cloud
   * goes in, and files named by their hash, as in an encrypted folder, whose
   * item is known. Other devices add what only they have seen; until then such
   * a file is not listed, and stays. Returns how many those are.
   */
  async rebuild(version: string | null, owners: Map<string, { itemKey: string; name: string }>): Promise<number> {
    const manifest: AttachmentManifest = { files: {} };
    await this.addVanished(manifest);
    const listed = new Set(Object.entries(manifest.files).flatMap(([hash, entry]) => allPaths(hash, entry)));
    let unlisted = 0;
    for (const file of await this.provider.list(`${this.cloudFolder}/attachments`)) {
      const path = `attachments/${file.name}`;
      const hash = /^([0-9a-f]{64})\b/.exec(file.name)?.[1];
      if (file.isDirectory || !hash || listed.has(path) || manifest.files[hash]) continue;
      const owner = owners.get(hash);
      if (!owner) { unlisted++; continue; }
      manifest.files[hash] = {
        originalName: owner.name, size: file.size, uploadedBy: "", uploadedAt: file.lastModified || new Date().toISOString(),
        extension: /\.\w{1,10}$/.exec(file.name)?.[0] || "", cloudPath: path, itemKey: owner.itemKey, itemKeys: [owner.itemKey],
      };
    }
    await this.provider.writeVersioned(this.path, JSON.stringify(manifest, null, 2), version);
    await this.remember(manifest);
    return unlisted;
  }

  /**
   * The cloud folder was emptied or is new. Its former entries are no accident
   * to be repaired: what the user deleted must not come back by itself.
   */
  async forget(): Promise<void> {
    if (!(await this.loadSeen()).size) return;
    await query("DELETE FROM seenEntries WHERE connection = ?", [this.connection]);
    this.seen!.clear();
  }

  private async checkWritten(text: string): Promise<void> {
    const { data } = await this.provider.readVersioned(this.path);
    if (new TextDecoder().decode(data) !== text) throw new ConflictError(this.path);
  }

  private async loadSeen(): Promise<Map<string, string>> {
    if (!this.seen) {
      const rows = await query("SELECT hash, entry FROM seenEntries WHERE connection = ?", [this.connection]);
      this.seen = new Map(rows.map(r => [r.hash, r.entry]));
    }
    return this.seen;
  }

  private async remember(manifest: AttachmentManifest): Promise<void> {
    const seen = await this.loadSeen();
    const changed = Object.entries(manifest.files)
      .map(([hash, entry]) => [hash, JSON.stringify(entry)] as const)
      .filter(([hash, text]) => seen.get(hash) !== text);
    const gone = Array.from(seen.keys()).filter(hash => !manifest.files[hash]);
    if (!changed.length && !gone.length) return;
    await transaction(async () => {
      for (const [hash, text] of changed) {
        await query("INSERT OR REPLACE INTO seenEntries (connection, hash, entry) VALUES (?, ?, ?)",
          [this.connection, hash, text]);
      }
      for (const hash of gone) {
        await query("DELETE FROM seenEntries WHERE connection = ? AND hash = ?", [this.connection, hash]);
      }
    });
    for (const [hash, text] of changed) seen.set(hash, text);
    for (const hash of gone) seen.delete(hash);
  }

  /** Put back what an old version of ZotCloud dropped. Returns whether anything was. */
  private async addVanished(manifest: AttachmentManifest): Promise<boolean> {
    const seen = await this.loadSeen();
    let changed = false;
    const directories = new Map<string, FileMetadata[]>();
    const isInCloud = async (path: string, size: number) => {
      const directory = path.slice(0, path.lastIndexOf("/"));
      let listing = directories.get(directory);
      if (!listing) {
        try {
          listing = await this.provider.list(`${this.cloudFolder}/${directory}`);
        } catch (err) {
          if (!(err instanceof NotFoundError)) throw err; // unknown is not "gone"
          listing = [];
        }
        directories.set(directory, listing);
      }
      const name = path.slice(directory.length + 1);
      return listing.some(f => !f.isDirectory && f.name === name && (f.size === size || f.size === 0));
    };

    for (const [hash, text] of seen) {
      const old: ManifestEntry = JSON.parse(text);
      const entry = manifest.files[hash];
      if (entry) {
        // Overwritten with an older copy of the same entry.
        for (const [key, files] of Object.entries(old.companions || {})) {
          if (entry.companions?.[key]) continue;
          entry.companions = { ...entry.companions, [key]: files };
          changed = true;
        }
        for (const [key, chain] of Object.entries(old.supersedes || {})) {
          if (entry.supersedes?.[key] || chain.some(h => olderVersions(manifest.files, h, key).includes(hash))) continue;
          entry.supersedes = { ...entry.supersedes, [key]: chain };
          changed = true;
        }
        changed = await this.repairPath(manifest, hash, entry, old, isInCloud) || changed;
        continue;
      }
      if (manifest.purged?.[hash]) continue;
      let path: string;
      try { path = entryPath(hash, old); } catch { continue; }
      // Another content may have taken the path meanwhile.
      if (!isTaken(manifest.files, path, hash) && await isInCloud(path, old.size)) {
        log(`Attachment entry ${hash.slice(0, 8)} had disappeared from the cloud manifest; adding it again`);
        manifest.files[hash] = old;
        changed = true;
      } else {
        await FileState.forgetHash(this.connection, hash); // if it is here, upload it again
      }
    }
    return changed;
  }

  /**
   * An old version of ZotCloud wrote back a list from before a move: the entry
   * names a place where the file no longer is.
   */
  private async repairPath(
    manifest: AttachmentManifest, hash: string, entry: ManifestEntry, old: ManifestEntry,
    isInCloud: (path: string, size: number) => Promise<boolean>,
  ): Promise<boolean> {
    let path: string;
    try {
      path = entryPath(hash, entry);
      if (path === entryPath(hash, old)) return false;
    } catch { return false; }
    if (await isInCloud(path, entry.size)) return false;
    for (const other of [...allPaths(hash, entry), ...allPaths(hash, old)]) {
      if (other === path || isTaken(manifest.files, other, hash) || !await isInCloud(other, entry.size)) continue;
      log(`Attachment entry ${hash.slice(0, 8)} named a former place; corrected`);
      setPath(hash, entry, other);
      delete entry.oldPaths![path]; // nothing is there
      return true;
    }
    // Not found: who has the file sends it again.
    const rows = await query("SELECT libraryID, itemKey FROM syncedFiles WHERE connection = ? AND hash = ?",
      [this.connection, hash]);
    for (const { libraryID, itemKey } of rows) await PendingUploads.add(this.connection, libraryID, itemKey);
    return false;
  }
}
