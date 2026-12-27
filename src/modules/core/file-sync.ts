import { AttachmentSync, DownloadJob, TransferFailure, UploadJob, UploadSummary } from "./attachment-sync";
import { AttachmentManifest, currentVersions, isMarked, olderVersions, ownersOf } from "./attachment-manifest";
import { existingPath, FileState, statFile } from "./file-state";
import { titleOf } from "./library-data";
import { PendingDownload, PendingDownloads } from "./pending-downloads";
import { PendingUploads } from "./pending-uploads";
import { activeLibraryItems } from "./snapshot";
import { query } from "./store";
import { TransferCancelledError, transferMonitor } from "./transfer-monitor";
import { getPref } from "../utils/prefs";
import { tr } from "../utils/l10n";
import { errorMessage } from "../utils/transfer";
import { log, logError } from "../utils/logger";

/**
 * Which attachment files have to move between this computer and one cloud
 * connection. Deciding is done here, transferring in attachment-sync.ts.
 */

export interface FileConnection {
  key: string;
  attachmentSync: AttachmentSync;
}

export interface TransferTotals {
  total: number;
  done: number;
  failed: number;
  cancelled: boolean;
  stoppedBy?: Error;
}

export type MissingReason =
  /** Never was on this computer. */
  | "never-downloaded"
  /** Was here; the user (or something else) removed it from the disk. */
  | "removed-here"
  /** The download failed; see `error`. */
  | "error"
  /** Waiting for its turn. */
  | "waiting"
  /** A linked file whose path cannot be reached now, e.g. a disk that is not connected. */
  | "linked";

export interface MissingFile {
  /** For recoverMissingFiles(). */
  id: string;
  connection: string;
  libraryID: number;
  itemKey: string;
  title: string;
  fileName: string;
  size: number | null;
  reason: MissingReason;
  error?: string;
  /** Whether it can be downloaded. */
  inCloud: boolean;
}

/** Automatic syncs look for changed files this often. */
const SCAN_INTERVAL_MS = 15 * 60 * 1000;
/** Reading files for the first time is spread over several syncs. */
const SCAN_BUDGET_MS = 10000;

let lastFullScan = 0;

/** For tests. */
export function resetScanSchedule(): void {
  lastFullScan = 0;
}

const isLinkedFile = (item: any) =>
  item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE;
const hasFile = (item: any) =>
  item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_URL;

async function libraryAttachments(libraryID: number): Promise<any[]> {
  return activeLibraryItems(await Zotero.Items.getAll(libraryID)).filter(i => i.isAttachment() && hasFile(i));
}

// --- Files changed outside Zotero ---

/**
 * Find files whose content changed since they were last seen, for instance a
 * PDF annotated in another program: Zotero sends no event for them. Returns
 * the items to announce to the other devices.
 */
export async function findChangedFiles(force = false): Promise<any[]> {
  if (!getPref("syncAttachments")) return [];
  if (!force && Date.now() - lastFullScan < SCAN_INTERVAL_MS) return [];
  const libraryID = Zotero.Libraries.userLibraryID;
  const known = await FileState.allLocal(libraryID);
  const changed: any[] = [];
  const deadline = Date.now() + SCAN_BUDGET_MS;
  let complete = true;
  for (const item of await libraryAttachments(libraryID)) {
    const before = known.get(item.key);
    const path = await existingPath(item);
    if (!path) continue; // missing is not deleted
    try {
      const stat = await statFile(path);
      if (before && before.size === stat.size && before.mtime === stat.mtime) continue;
      if (Date.now() > deadline) { complete = false; continue; }
      const now = await FileState.read(libraryID, item.key, path);
      if (before && before.hash !== now.hash) {
        // First, so that a crash after setLocal cannot make the change invisible.
        await PendingUploads.contentChanged(libraryID, item.key);
        changed.push(item);
        continue; // setLocal happens when it is announced, see acceptChange()
      }
      await FileState.setLocal(libraryID, item.key, now);
    } catch (err) {
      log(`Could not check the file of ${item.key}, will try again: ${errorMessage(err)}`);
    }
  }
  if (complete) lastFullScan = Date.now();
  return changed;
}

/** The change is in the change log now. */
export async function acceptChange(item: any): Promise<void> {
  const path = await existingPath(item);
  if (path) await FileState.setLocal(item.libraryID, item.key, await FileState.read(item.libraryID, item.key, path));
}

/**
 * Compare the files here with those the cloud lists. Files it does not have
 * (failed long ago, or on another connection only) are queued for upload, and
 * newer versions this computer missed are queued for download.
 */
export async function queueUnsyncedFiles(conn: FileConnection): Promise<void> {
  if (!getPref("syncAttachments")) return;
  const libraryID = Zotero.Libraries.userLibraryID;
  const maxSize = getPref("maxAttachmentSize") || 0;
  const rows = await query(
    `SELECT l.itemKey AS itemKey, l.hash AS hash, l.size AS size FROM localFiles l
     LEFT JOIN syncedFiles s ON s.connection = ? AND s.libraryID = l.libraryID AND s.itemKey = l.itemKey
     LEFT JOIN pendingUploads p ON p.connection = ? AND p.libraryID = l.libraryID AND p.itemKey = l.itemKey
     WHERE l.libraryID = ? AND p.itemKey IS NULL AND (s.hash IS NULL OR s.hash != l.hash)`,
    [conn.key, conn.key, libraryID],
  );
  const unsynced: Array<{ item: any; hash: string }> = [];
  for (const row of rows) {
    if (maxSize > 0 && row.size > maxSize) continue;
    const item = Zotero.Items.getByLibraryAndKey(libraryID, row.itemKey);
    if (!item || item.deleted || !item.isAttachment()) {
      if (!item) await query("DELETE FROM localFiles WHERE libraryID = ? AND itemKey = ?", [libraryID, row.itemKey]);
      continue;
    }
    if (await existingPath(item)) unsynced.push({ item, hash: row.hash });
  }
  const { files, purged } = await conn.attachmentSync.manifests.read();
  const undecided = await undecidedFiles(conn, files);
  await reclaimFiles(conn, files, purged || {}, undecided);
  const current = currentVersions(files);
  for (const { item, hash } of unsynced) {
    if (undecided.has(`${libraryID}:${item.key}`)) continue;
    const entry = files[hash];
    if (!entry || entry.removedAt || !ownersOf(entry).includes(item.key)) {
      await PendingUploads.add(conn.key, libraryID, item.key, true);
      continue;
    }
    const own = entry.uploadedBy === conn.attachmentSync.deviceId;
    await FileState.setSynced(conn.key, libraryID, item.key, { hash, origin: own ? "local" : "remote" });
    const wanted = current.get(item.key);
    if (wanted && wanted !== hash) await PendingDownloads.add(conn.key, libraryID, item.key, wanted);
  }
  try {
    await conn.attachmentSync.finishMoves(files);
  } catch (err) {
    if (err instanceof TransferCancelledError) throw err;
    log(`Unfinished moves will be tried again: ${errorMessage(err)}`); // no reason to stop the sync
  }
}

/**
 * A connection keeps its key when it moves to another folder or server. What
 * was uploaded to the old one is not in the new one, and has to go there too:
 * also the file of an item now in the Trash, which may be restored later.
 */
export async function forgetFilesOfOtherFolder(conn: FileConnection): Promise<void> {
  const libraryID = Zotero.Libraries.userLibraryID;
  const synced = await FileState.allSynced(conn.key, libraryID);
  if (!synced.size) return;
  let list: AttachmentManifest;
  try {
    list = await conn.attachmentSync.manifests.read();
  } catch (err) {
    if (getPref("syncAttachments")) throw err;
    // Files are not synced now, so their list must not keep the rest from syncing.
    log(`Could not compare the files with ${conn.key}: ${errorMessage(err)}`);
    return;
  }
  const { files, purged } = list;
  for (const [itemKey, { hash }] of synced) {
    if (!files[hash] && !purged?.[hash]) await FileState.forgetSynced(conn.key, libraryID, itemKey, hash);
  }
}

/**
 * An item here uses a file that the cloud list gives up for removal, or that
 * no longer names the item (an old version of ZotCloud wrote back an earlier
 * list, or the item was erased elsewhere and kept here). Claim it again.
 */
async function reclaimFiles(
  conn: FileConnection, files: AttachmentManifest["files"], purged: NonNullable<AttachmentManifest["purged"]>,
  undecided: Set<string>,
): Promise<void> {
  const libraryID = Zotero.Libraries.userLibraryID;
  for (const [itemKey, { hash }] of await FileState.allSynced(conn.key, libraryID)) {
    if (undecided.has(`${libraryID}:${itemKey}`)) continue;
    const entry = files[hash];
    if (entry ? !isMarked(entry) && ownersOf(entry).includes(itemKey) : !purged[hash]) continue;
    // A replaced version is given up on purpose.
    if (Object.keys(files).some(newer => olderVersions(files, newer, itemKey).includes(hash))) continue;
    const item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
    if (!item || item.deleted || !item.isAttachment() || !await existingPath(item)) continue;
    const maxSize = getPref("maxAttachmentSize") || 0;
    if (maxSize > 0 && ((await FileState.local(libraryID, itemKey))?.size || 0) > maxSize) continue;
    log(`Attachment ${itemKey} is still used here; uploading it again if needed`);
    await PendingUploads.add(conn.key, libraryID, itemKey, true);
  }
}

/**
 * Items with an open conflict whose file here may just be an old copy. If it
 * were uploaded now, it would count as the newest version, and the other
 * devices would go back to it: it waits for the user's decision. A file edited
 * here since its last sync does not wait, as its entry says what it replaces.
 */
async function undecidedFiles(conn: FileConnection, files: AttachmentManifest["files"]): Promise<Set<string>> {
  const undecided = new Set<string>();
  for (const { id, connection, libraryID, itemKey, remoteHash } of await FileState.conflicts()) {
    // Without the other version, e.g. in another folder, there is nothing to go back from.
    if (connection !== conn.key || !files[remoteHash]) continue;
    const item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
    const path = item && await existingPath(item);
    if (!path) continue;
    try {
      const { hash } = await FileState.read(libraryID, itemKey, path);
      if (hash === remoteHash || olderVersions(files, hash, itemKey).includes(remoteHash)) {
        await FileState.removeConflict(id); // decided on another device, or by a later edit
        continue;
      }
      const synced = await FileState.synced(conn.key, libraryID, itemKey);
      if (synced && synced.hash !== hash) continue;
    } catch (err) {
      log(`Could not read the file of ${itemKey}: ${errorMessage(err)}`);
    }
    undecided.add(`${libraryID}:${itemKey}`);
  }
  return undecided;
}

// --- Uploads ---

/** Upload what is queued. `announce` gets the items the other devices have to be told about. */
export async function drainUploads(
  conn: FileConnection,
  options: { force?: boolean; only?: Set<string>; announce?: (item: any) => Promise<void> } = {},
): Promise<UploadSummary & { total: number; failures: string[]; hashes: Map<string, string> }> {
  const failures: string[] = [];
  const hashes = new Map<string, string>();
  const nothing = { done: 0, tooLarge: 0, noFile: 0, failed: 0, cancelled: false, total: 0, failures, hashes };
  if (!getPref("syncAttachments")) return nothing;

  const jobs: UploadJob[] = [];
  const due = await PendingUploads.due(conn.key, !!options.force);
  // `only` is Push: there the user has decided for the files of this computer.
  const undecided = !options.only && due.length && (await FileState.conflicts()).some(c => c.connection === conn.key)
    ? await undecidedFiles(conn, (await conn.attachmentSync.manifests.read()).files) : new Set<string>();
  for (const entry of due) {
    const id = `${entry.libraryID}:${entry.itemKey}`;
    if (options.only && !options.only.has(id)) continue;
    if (undecided.has(id)) {
      await PendingUploads.remove(entry); // resolveFileConflict() uploads it
      transferMonitor.clearFailure(AttachmentSync.uploadKey(conn.key, entry.libraryID, entry.itemKey));
      continue;
    }
    const item = Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey);
    if (item && item.isAttachment()) jobs.push({ item, entry });
    else {
      await PendingUploads.remove(entry); // erased meanwhile
      transferMonitor.clearFailure(AttachmentSync.uploadKey(conn.key, entry.libraryID, entry.itemKey));
    }
  }
  if (!jobs.length) return nothing;

  const summary = await conn.attachmentSync.uploadAll(jobs, async ({ item, entry }, outcome) => {
    if (outcome.status === "failed") {
      failures.push(`${titleOf(item)}: ${errorMessage(outcome.failure.error)}`);
    } else if (outcome.status === "done") {
      hashes.set(`${item.libraryID}:${item.key}`, outcome.hash);
      if (entry.announce) await options.announce?.(item);
    }
  }, transferMonitor.token);
  return { ...summary, total: jobs.length, failures, hashes };
}

// --- Downloads ---

/** Download what is queued. Files that fail stay queued, with growing delays. */
export async function drainDownloads(conn: FileConnection, force = false): Promise<TransferTotals> {
  const totals: TransferTotals = { total: 0, done: 0, failed: 0, cancelled: false };
  if (!getPref("syncAttachments")) return totals;

  type Job = DownloadJob & { entry: PendingDownload };
  const jobs: Job[] = [];
  for (const entry of await PendingDownloads.due(conn.key, force)) {
    const item = Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey);
    if (!item || !item.isAttachment()) {
      await PendingDownloads.remove(entry); // deleted meanwhile
      transferMonitor.clearFailure(AttachmentSync.downloadKey(conn.key, entry.libraryID, entry.itemKey));
    } else if (await wasRemovedHere(item)) {
      await PendingDownloads.remove(entry);
      transferMonitor.clearFailure(AttachmentSync.downloadKey(conn.key, entry.libraryID, entry.itemKey));
      transferMonitor.record("info",
        `${titleOf(item)}: its file was removed from this computer, not downloading it again`);
    } else jobs.push({ item, hash: entry.hash, entry });
  }
  totals.total = jobs.length;
  if (!jobs.length) return totals;

  const summary = await conn.attachmentSync.downloadAll(jobs, async (job, outcome) => {
    const { entry } = job as Job;
    if (typeof outcome === "object") {
      const { error, kind, retryAfterMs } = outcome as TransferFailure;
      await PendingDownloads.postpone(entry, errorMessage(error), { permanent: kind === "permanent", retryAfterMs });
    } else if (outcome === "unavailable") await PendingDownloads.postpone(entry, null);
    else await PendingDownloads.remove(entry);
  });
  return { ...totals, ...summary };
}

/** Seen here before and not here now: only the user may bring it back. */
async function wasRemovedHere(item: any): Promise<boolean> {
  if (isLinkedFile(item) || !await FileState.local(item.libraryID, item.key)) return false;
  if (await existingPath(item)) return false;
  // Renamed in the library, the file is still there under the old name.
  try {
    const directory = PathUtils.join(Zotero.DataDirectory.dir, "storage", item.key);
    if (await IOUtils.exists(directory)) {
      const names = (await IOUtils.getChildren(directory)).map((p: string) => PathUtils.filename(p));
      if (names.some((name: string) => !name.startsWith("."))) return false;
    }
  } catch { /* unreadable: treat it as removed, nothing is lost */ }
  return true;
}

/** Queue the files the cloud lists that are missing here. Returns how many were left out. */
export async function queueMissingFiles(
  conn: FileConnection, files: AttachmentManifest["files"], includeRemoved: boolean,
): Promise<{ skippedRemoved: number }> {
  const libraryID = Zotero.Libraries.userLibraryID;
  let skippedRemoved = 0;
  for (const [itemKey, hash] of currentVersions(files)) {
    const item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
    if (!item || !item.isAttachment() || isLinkedFile(item) || !hasFile(item) || await existingPath(item)) continue;
    if (await wasRemovedHere(item)) {
      if (!includeRemoved) { skippedRemoved++; continue; }
      await forgetFile(libraryID, itemKey);
    }
    // A queued version the cloud still has comes from the item itself: trust it.
    const queued = await PendingDownloads.queuedHash(conn.key, libraryID, itemKey);
    if (queued && files[queued]) continue;
    await PendingDownloads.add(conn.key, libraryID, itemKey, hash);
  }
  return { skippedRemoved };
}

async function forgetFile(libraryID: number, itemKey: string): Promise<void> {
  await query("DELETE FROM localFiles WHERE libraryID = ? AND itemKey = ?", [libraryID, itemKey]);
  await query("DELETE FROM syncedFiles WHERE libraryID = ? AND itemKey = ?", [libraryID, itemKey]);
}

// --- Missing files: listed, and downloaded only when the user asks ---

/** Every attachment without its file on this computer, with the reason. Downloads nothing. */
export async function listMissingFiles(connections: FileConnection[]): Promise<MissingFile[]> {
  const storage = PathUtils.join(Zotero.DataDirectory.dir, "storage");
  const libraryID = Zotero.Libraries.userLibraryID;
  const items = await libraryAttachments(libraryID);
  if (items.some(i => !isLinkedFile(i)) && await FileState.allLocal(libraryID).then(m => m.size > 0) &&
      !await IOUtils.exists(storage)) {
    throw new Error(`The Zotero storage folder cannot be reached: ${storage}`);
  }

  const missing: any[] = [];
  for (const item of items) if (!await existingPath(item)) missing.push(item);
  if (!missing.length) return [];

  const clouds = [];
  for (const conn of connections) {
    const { files } = await conn.attachmentSync.manifests.read();
    clouds.push({
      conn, files, current: currentVersions(files),
      queue: new Map((await PendingDownloads.all(conn.key)).map(e => [`${e.libraryID}:${e.itemKey}`, e])),
    });
  }

  const result: MissingFile[] = [];
  for (const item of missing) {
    const cloud = clouds.find(c => c.current.has(item.key)) || clouds[0];
    const hash = cloud?.current.get(item.key);
    const entry = hash ? cloud!.files[hash] : undefined;
    const queued = cloud?.queue.get(`${libraryID}:${item.key}`);
    let reason: MissingReason = "never-downloaded";
    if (isLinkedFile(item)) reason = "linked";
    else if (queued?.lastError) reason = "error";
    else if (queued) reason = "waiting";
    else if (await wasRemovedHere(item) || await wasIndexed(item)) reason = "removed-here";
    result.push({
      id: `${cloud?.conn.key || ""}:${libraryID}:${item.key}`,
      connection: cloud?.conn.key || "",
      libraryID,
      itemKey: item.key,
      title: titleOf(item),
      fileName: item.attachmentFilename || entry?.originalName || "",
      size: entry?.size ?? null,
      reason,
      ...(reason === "error" ? { error: queued!.lastError! } : {}),
      inCloud: !!entry && reason !== "linked",
    });
  }
  return result;
}

/** Zotero had read the text of the file: it was here before ZotCloud kept track. */
async function wasIndexed(item: any): Promise<boolean> {
  try {
    const rows = await Zotero.DB.queryAsync("SELECT itemID FROM fulltextItems WHERE itemID = ?", [item.id]);
    return (rows || []).length > 0;
  } catch {
    return false;
  }
}

/** The user asked for these files (ids from listMissingFiles). */
export async function recoverMissingFiles(
  connections: FileConnection[], ids: string[],
): Promise<TransferTotals> {
  const wanted = new Set(ids);
  const totals: TransferTotals = { total: 0, done: 0, failed: 0, cancelled: false };
  const missing = (await listMissingFiles(connections)).filter(f => wanted.has(f.id) && f.inCloud);
  for (const conn of connections) {
    const mine = missing.filter(f => f.connection === conn.key);
    if (!mine.length) continue;
    const { files } = await conn.attachmentSync.manifests.read();
    const current = currentVersions(files);
    for (const file of mine) {
      await forgetFile(file.libraryID, file.itemKey);
      await PendingDownloads.add(conn.key, file.libraryID, file.itemKey, current.get(file.itemKey)!);
    }
    const run = await drainDownloads(conn, true);
    totals.total += run.total;
    totals.done += run.done;
    totals.failed += run.failed;
    totals.cancelled ||= run.cancelled;
    totals.stoppedBy ||= run.stoppedBy;
  }
  return totals;
}

// --- Conflicts: the file was changed here and on another device ---

export async function showFileConflicts(): Promise<void> {
  const count = (await FileState.conflicts()).length;
  if (count) {
    transferMonitor.notice("file-conflicts", tr("zotcloud-notice-file-conflicts", { count }));
  } else transferMonitor.clearNotice("file-conflicts");
}

/**
 * local: this version becomes the current one everywhere. remote: the version
 * from the cloud replaces it here. both: the cloud version is added as a
 * separate attachment. In every case both contents stay in the cloud.
 */
export async function resolveFileConflict(
  connections: FileConnection[], id: string, choice: "local" | "remote" | "both",
): Promise<{ announce: any | null }> {
  const conflict = (await FileState.conflicts()).find(c => c.id === id);
  if (!conflict) throw new Error("This conflict no longer exists");
  const conn = connections.find(c => c.key === conflict.connection);
  if (!conn) throw new Error(`Not connected: ${conflict.connection}`);
  const { libraryID, itemKey, remoteHash } = conflict;
  const item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
  if (!item) {
    await FileState.removeConflict(id);
    throw new Error("The item is no longer in the library");
  }

  // The connection may have moved to a folder that never had it.
  const inCloud = async () => !!(await conn.attachmentSync.manifests.read()).files[remoteHash];
  const missing = "The other version is not in the cloud folder used now; nothing was changed. " +
    "Keep the version on this computer, or connect the device that has the other one";
  if (choice !== "local" && !await inCloud()) throw new Error(missing);

  // Whatever is chosen, the version here must be safe in the cloud first.
  const hash = await conn.attachmentSync.uploadAttachment(item, transferMonitor.token);
  if (!hash) throw new Error("The version on this computer could not be uploaded; nothing was changed");

  if (choice === "both") await conn.attachmentSync.addAsSeparateItem(item, remoteHash);
  const winner = choice === "remote" ? remoteHash : hash;
  await conn.attachmentSync.declareCurrent(itemKey, winner, choice === "remote" ? hash : remoteHash);
  if (choice === "remote") {
    await PendingDownloads.add(conn.key, libraryID, itemKey, remoteHash);
    const run = await drainDownloads(conn, true);
    if (run.cancelled) throw new TransferCancelledError();
    if (run.failed) throw new Error("The version from the cloud could not be downloaded; it will be tried again");
    if ((await FileState.local(libraryID, itemKey))?.hash !== remoteHash) {
      // Not a failure for the queue, which would wait for the file for ever.
      if (await inCloud()) throw new Error("The version from the cloud could not be downloaded; it will be tried again");
      for (const entry of await PendingDownloads.all(conn.key)) {
        if (entry.itemKey === itemKey && entry.hash === remoteHash) await PendingDownloads.remove(entry);
      }
      throw new Error(missing);
    }
  }
  await FileState.removeConflict(id);
  await showFileConflicts().catch(err => logError("Could not count file conflicts", err));
  return { announce: choice === "remote" ? null : item };
}
