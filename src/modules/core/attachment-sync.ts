import { CloudProvider } from "../providers/provider";
import { StateManager } from "./state-manager";
import { computeFileHash, computeHash } from "../crypto/hashing";
import { CancelToken, TransferCancelledError, transferMonitor } from "./transfer-monitor";
import { errorMessage, isAuthError, runPool, withRetry } from "../utils/transfer";
import { log, logError } from "../utils/logger";
import { getPref } from "../utils/prefs";
import { tr } from "../utils/l10n";
import { clearTooLarge, reportTooLarge } from "../utils/skipped";

/**
 * AttachmentSync handles upload/download of attachment files (PDFs, snapshots, etc.)
 * to/from cloud storage.
 *
 * Strategy:
 * - Files stored on cloud as /ZotCloud/attachments/{sha256hash}.{ext}
 * - Hash manifest at /ZotCloud/attachments/_manifest.json tracks all known hashes
 * - Before uploading, check if hash exists in manifest → skip if so (dedup)
 * - When pulling, download only files not already present locally
 * - Max attachment size preference enforced before upload
 */

/** Files downloaded at the same time. */
const MAX_PARALLEL_DOWNLOADS = 3;
/** Give up on the run after this many files in a row fail (server down, disk full). */
const MAX_CONSECUTIVE_FAILURES = 6;

/**
 * - done: downloaded, or already present with the same content
 * - kept-local: the local file differs and was left alone
 * - unavailable: the cloud manifest does not list this file (yet)
 */
export type DownloadOutcome = "done" | "kept-local" | "unavailable";

export interface DownloadJob {
  item: any;
  hash: string;
}

export interface DownloadSummary {
  failed: number;
  cancelled: boolean;
  /** Set when the whole run stopped: sign-in needed or the server is unreachable. */
  stoppedBy?: Error;
}

/** Hash manifest: maps sha256 hash → cloud file info */
interface AttachmentManifest {
  /** hash → file entry */
  files: Record<
    string,
    {
      originalName: string;
      size: number;
      uploadedBy: string;
      uploadedAt: string;
      extension: string;
      /** Human-readable cloud path (relative to cloudFolder) when file organization is enabled */
      cloudPath?: string;
      /** Zotero item key that owns this attachment (primary; kept for back-compat) */
      itemKey?: string;
      /** ALL item keys that reference this file. The cloud file is only deleted
       *  once every owner is gone — deleting one owner must not orphan the rest. */
      itemKeys?: string[];
      /** Parent item key (the reference this attachment belongs to) */
      parentItemKey?: string;
    }
  >;
}

/** Folder organization strategies */
type FolderOrganization = "none" | "author" | "year" | "itemtype" | "journal" | "author-year" | "year-author";

/** Characters forbidden in file/folder names on most OSes */
const SANITIZE_RE = /[/\\:*?"<>|]/g;

/** Function words to strip for {titleshort} */
const FUNCTION_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "do", "does", "did", "will", "would",
  "could", "should", "may", "might", "shall", "can", "not", "no",
]);

/** Metadata extracted from a Zotero item for path template resolution */
export interface ItemMetadata {
  authors: string;
  firstAuthor: string;
  lastAuthor: string;
  year: string;
  title: string;
  titleShort: string;
  journal: string;
  itemType: string;
  originalFilename: string;
}

/** Sanitize a string for use in file/folder names */
function sanitize(s: string): string {
  return s.replace(SANITIZE_RE, "").trim() || "Unknown";
}

/** Truncate a string to maxLen characters */
function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen).trimEnd();
}

export class AttachmentSync {
  private provider: CloudProvider;
  private stateManager: StateManager;
  private cloudFolder: string;
  private manifest: AttachmentManifest | null = null;

  constructor(
    provider: CloudProvider,
    stateManager: StateManager,
    cloudFolder: string,
  ) {
    this.provider = provider;
    this.stateManager = stateManager;
    this.cloudFolder = cloudFolder;
  }

  /** The cloud folder is being replaced: nothing counts as already uploaded. */
  startEmptyManifest(): void {
    this.manifest = { files: {} };
  }

  /** Read the manifest again before its next use. */
  forgetManifest(): void {
    this.manifest = null;
  }

  /** Load the attachment manifest from cloud */
  async loadManifest(): Promise<void> {
    const manifestPath = `${this.cloudFolder}/attachments/_manifest.json`;
    try {
      const data = await this.provider.download(manifestPath);
      this.manifest = JSON.parse(new TextDecoder().decode(data));
      return;
    } catch (err) {
      // Only treat a genuinely-absent manifest (404 / not found) as empty. A
      // transient/server error must NOT reset it — otherwise the next
      // saveManifest() would overwrite the cloud copy and wipe every hash→file
      // mapping. We key off the download error message (providers throw a
      // "not found"/404 error on absence) rather than a second, correlated
      // exists() request that also fails during the same outage.
      const msg = err instanceof Error ? err.message : String(err);
      const absent = /\bnot found\b|(^|[^0-9])404([^0-9]|$)/i.test(msg);
      if (absent) {
        this.manifest = { files: {} };
      } else if (!this.manifest) {
        // Unknown error and nothing cached → fail loudly so callers skip rather
        // than persist an empty manifest over the real one.
        throw err instanceof Error ? err : new Error(msg);
      }
      // else: keep the previously-loaded manifest.
    }
  }

  /** Merge the current hash's owners with a new owner key (deduplicated). */
  private static addOwner(entry: { itemKey?: string; itemKeys?: string[] }, key: string): void {
    const owners = new Set<string>(entry.itemKeys ?? (entry.itemKey ? [entry.itemKey] : []));
    owners.add(key);
    entry.itemKeys = Array.from(owners);
    if (!entry.itemKey) entry.itemKey = key;
  }

  /** If a DIFFERENT hash already occupies cloudPath, disambiguate with a short hash. */
  private disambiguateCloudPath(cloudPath: string, hash: string): string {
    if (!this.manifest) return cloudPath;
    const collision = Object.entries(this.manifest.files).some(
      ([h, e]) => h !== hash && e.cloudPath === cloudPath,
    );
    if (!collision) return cloudPath;
    const slash = cloudPath.lastIndexOf("/");
    const dot = cloudPath.lastIndexOf(".");
    const short = hash.slice(0, 8);
    return dot > slash
      ? `${cloudPath.slice(0, dot)}-${short}${cloudPath.slice(dot)}`
      : `${cloudPath}-${short}`;
  }

  /** Save the attachment manifest to cloud */
  private async saveManifest(): Promise<void> {
    if (!this.manifest) return;
    const manifestPath = `${this.cloudFolder}/attachments/_manifest.json`;
    await this.provider.upload(
      manifestPath,
      JSON.stringify(this.manifest, null, 2),
    );
  }

  /**
   * Upload an attachment to cloud if not already present (dedup by hash).
   * Returns the hash if uploaded/exists, or null if skipped (too large, no file, etc.)
   *
   * Pass a token only when the caller publishes nothing after a cancellation.
   * Otherwise uploads run to the end, so the cloud never lists missing files.
   */
  async uploadAttachment(item: any, token = new CancelToken()): Promise<string | null> {
    if (!item.isAttachment()) return null;

    const syncAttachments = getPref("syncAttachments");
    if (!syncAttachments) return null;

    const filePath = await this.getAttachmentPath(item);
    if (!filePath) return null;

    // Check file exists
    const exists = await IOUtils.exists(filePath);
    if (!exists) {
      log(`Attachment file not found: ${filePath}`);
      return null;
    }

    // Check file size against max
    const stat = await IOUtils.stat(filePath);
    const maxSize = getPref("maxAttachmentSize") || 0; // 0 = no limit
    if (maxSize > 0 && stat.size > maxSize) {
      reportTooLarge(item, stat.size);
      return null;
    }

    clearTooLarge(item);

    // Compute hash
    const hash = await computeFileHash(filePath);

    // Check manifest for dedup
    if (!this.manifest) await this.loadManifest();

    // Build the desired cloud path based on current settings
    let cloudPath: string;
    try {
      cloudPath = this.resolveCloudPath(item);
    } catch (err) {
      // Fallback to flat hash-based path if metadata extraction fails
      const ext = this.getFileExtension(filePath);
      cloudPath = `attachments/${hash}${ext}`;
      log(`resolveCloudPath failed for ${item.key}, using hash fallback: ${err}`);
    }

    // Never let two different files land on the same cloud path.
    cloudPath = this.disambiguateCloudPath(cloudPath, hash);

    const existing = this.manifest!.files[hash];
    if (existing) {
      // Same content already uploaded — record this item as an owner too, so
      // deleting a different owner later won't orphan this one.
      AttachmentSync.addOwner(existing, item.key);

      if (existing.cloudPath && existing.cloudPath !== cloudPath) {
        // Path changed — move the file on cloud.
        const from = existing.cloudPath;
        const moved = await this.moveAttachment(from, cloudPath);
        if (moved) {
          existing.cloudPath = cloudPath;
          log(`Attachment ${item.key} reorganized: ${from} → ${cloudPath}`);
        }
      } else if (!existing.cloudPath) {
        existing.cloudPath = cloudPath; // legacy entry without a stored path
      }
      await this.saveManifest();
      log(`Attachment ${item.key} already in cloud (hash dedup)`);
      return hash;
    }

    const remotePath = `${this.cloudFolder}/${cloudPath}`;
    const ext = this.getFileExtension(filePath);

    log(`Uploading attachment ${item.key} → ${cloudPath} (${this.formatSize(stat.size)})`);
    const name = item.getDisplayTitle?.() || item.key;
    const failureKey = `upload:${item.key}`;
    const transfer = transferMonitor.startFile(name);

    try {
      const fileData = await IOUtils.read(filePath);
      await withRetry(
        () => this.provider.upload(remotePath, fileData.buffer as ArrayBuffer),
        token,
      );

      // Update manifest with cloud path and item key
      this.manifest!.files[hash] = {
        originalName: this.getFileName(filePath),
        size: stat.size,
        uploadedBy: this.stateManager.deviceId,
        uploadedAt: new Date().toISOString(),
        extension: ext,
        cloudPath,
        itemKey: item.key,
        itemKeys: [item.key],
        parentItemKey: item.parentKey || undefined,
      };
      await this.saveManifest();

      transferMonitor.finishFile(transfer, failureKey);
      log(`Uploaded attachment ${item.key}: ${hash}${ext}`);
      return hash;
    } catch (err) {
      if (err instanceof TransferCancelledError) {
        transferMonitor.abandonFile(transfer);
        throw err;
      }
      logError(`Failed to upload attachment ${item.key}`, err);
      transferMonitor.finishFile(transfer, failureKey, errorMessage(err));
      return null;
    }
  }

  /**
   * Download one attachment by hash and link it to its Zotero item.
   * Throws on failure; the content is verified before anything is written.
   */
  private async downloadAttachment(item: any, hash: string): Promise<DownloadOutcome> {
    const entry = this.manifest!.files[hash];
    if (!entry) {
      log(`Hash ${hash.slice(0, 12)}... not found in attachment manifest`);
      transferMonitor.record("info", `${item.getDisplayTitle?.() || item.key}: not in the cloud yet, will check again`);
      return "unavailable";
    }

    const localPath = await this.getAttachmentPath(item);
    if (localPath && await IOUtils.exists(localPath)) {
      const localHash = await computeFileHash(localPath);
      if (localHash === hash) return "done";
      // Local file diverged from cloud (e.g. annotated locally). Do NOT
      // overwrite/repoint it — that silently discards local changes.
      log(`Attachment ${item.key} differs locally (local ${localHash.slice(0, 8)} vs cloud ${hash.slice(0, 8)}); keeping local copy`);
      return "kept-local";
    }

    // A linked file lives where the user put it, maybe on a disk that is not
    // connected now. Pointing it at Zotero storage would break the link.
    if (item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE) {
      log(`Attachment ${item.key} is a linked file; leaving its path alone`);
      return "kept-local";
    }

    // Use cloudPath if available, fall back to hash-based path
    const remotePath = entry.cloudPath
      ? `${this.cloudFolder}/${entry.cloudPath}`
      : `${this.cloudFolder}/attachments/${hash}${entry.extension}`;

    log(`Downloading attachment ${item.key} (${this.formatSize(entry.size)})`);
    const token = transferMonitor.token;
    const transfer = transferMonitor.startFile(item.getDisplayTitle?.() || entry.originalName || item.key);
    const failureKey = AttachmentSync.downloadKey(item.key);

    try {
      const data = await withRetry(async () => {
        const buffer = await this.provider.download(remotePath, {
          token,
          onProgress: (loaded, total) =>
            transferMonitor.progressFile(transfer, loaded, total || entry.size),
        });
        // A truncated transfer or a cloud path collision must never reach the
        // library, so check the content before writing it.
        const gotHash = await computeHash(new Uint8Array(buffer));
        if (gotHash !== hash) {
          throw new Error(`Content mismatch (got ${gotHash.slice(0, 8)}, want ${hash.slice(0, 8)})`);
        }
        return new Uint8Array(buffer);
      }, token, (attempt, err) =>
        transferMonitor.record("info", `${entry.originalName}: retry ${attempt} after: ${errorMessage(err)}`));

      token.throwIfCancelled();
      const storageDir = this.getStorageDir(item.key);
      await IOUtils.makeDirectory(storageDir, { ignoreExisting: true });
      const targetPath = PathUtils.join(storageDir, entry.originalName);
      // Write to a temporary file and rename: quitting midway must not leave a
      // partial file that later looks like a local edit.
      await IOUtils.write(targetPath, data, { tmpPath: `${targetPath}.zotcloud-part` });

      if (item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_URL) {
        item.attachmentPath = `storage:${entry.originalName}`;
        await item.saveTx({ skipNotifier: true });
      }

      transferMonitor.finishFile(transfer, failureKey);
      return "done";
    } catch (err) {
      if (err instanceof TransferCancelledError) {
        transferMonitor.abandonFile(transfer);
      } else {
        transferMonitor.finishFile(transfer, failureKey, errorMessage(err));
      }
      throw err;
    }
  }

  static downloadKey(itemKey: string): string {
    return `download:${itemKey}`;
  }

  /**
   * Download files in the background, a few at a time. Each result is reported
   * through onResult as soon as it is known so the caller can persist it.
   */
  async downloadAll(
    jobs: DownloadJob[],
    onResult: (job: DownloadJob, outcome: DownloadOutcome | Error) => Promise<void>,
  ): Promise<DownloadSummary> {
    const summary: DownloadSummary = { failed: 0, cancelled: false };
    if (jobs.length === 0) return summary;

    // Other devices keep adding files, so a manifest cached earlier is stale.
    await this.loadManifest();

    let consecutiveFailures = 0;
    transferMonitor.beginRun("Downloading attachments", jobs.length, true);
    try {
      await runPool(jobs, MAX_PARALLEL_DOWNLOADS, async (job) => {
        if (transferMonitor.token.cancelled) {
          summary.cancelled = true;
          return false;
        }
        try {
          const outcome = await this.downloadAttachment(job.item, job.hash);
          consecutiveFailures = 0;
          transferMonitor.clearFailure(AttachmentSync.downloadKey(job.item.key));
          await onResult(job, outcome);
          return true;
        } catch (err) {
          if (err instanceof TransferCancelledError) {
            summary.cancelled = true;
            return false;
          }
          const error = err instanceof Error ? err : new Error(String(err));
          summary.failed++;
          if (isAuthError(error)) {
            summary.stoppedBy = error;
            return false;
          }
          await onResult(job, error);
          if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            summary.stoppedBy = error;
            return false;
          }
          return !summary.stoppedBy;
        }
      });
    } finally {
      transferMonitor.endRun();
    }
    return summary;
  }

  // --- Delete ---

  /**
   * Delete cloud attachment(s) associated with a Zotero item key.
   * Removes the file from cloud storage and the entry from the manifest.
   * Returns the number of files deleted.
   */
  async deleteAttachmentByItemKey(itemKey: string): Promise<number> {
    if (!this.manifest) await this.loadManifest();
    if (!this.manifest) return 0;

    let deletedCount = 0;
    let changed = false;

    for (const [hash, entry] of Object.entries(this.manifest.files)) {
      const owners = new Set<string>(entry.itemKeys ?? (entry.itemKey ? [entry.itemKey] : []));
      if (!owners.has(itemKey)) continue;

      owners.delete(itemKey);
      changed = true;

      if (owners.size > 0) {
        // Other items still reference this exact file — keep it, just drop this
        // owner. Deleting the shared file would break the remaining owners.
        entry.itemKeys = Array.from(owners);
        if (entry.itemKey === itemKey) entry.itemKey = entry.itemKeys[0];
        log(`Attachment ${hash.slice(0, 8)}... still has ${owners.size} owner(s); keeping cloud file`);
        continue;
      }

      // Last owner removed — delete the cloud file and drop the manifest entry.
      const remotePath = entry.cloudPath
        ? `${this.cloudFolder}/${entry.cloudPath}`
        : `${this.cloudFolder}/attachments/${hash}${entry.extension}`;
      try {
        await this.provider.delete(remotePath);
        log(`Deleted cloud attachment for item ${itemKey}: ${remotePath}`);
        deletedCount++;
      } catch (err) {
        logError(`Failed to delete cloud attachment ${remotePath}`, err);
      }
      delete this.manifest.files[hash];
    }

    if (changed) {
      await this.saveManifest();
    }

    return deletedCount;
  }

  // --- Move / Reorganize ---

  /** Move a single attachment from oldPath to newPath on cloud */
  private async moveAttachment(oldCloudPath: string, newCloudPath: string): Promise<boolean> {
    const fromPath = `${this.cloudFolder}/${oldCloudPath}`;
    const toPath = `${this.cloudFolder}/${newCloudPath}`;

    // Try provider MOVE first (efficient, no re-upload)
    if (this.provider.move) {
      try {
        const ok = await this.provider.move(fromPath, toPath);
        if (ok) return true;
      } catch (err) {
        log(`MOVE not supported or failed, falling back to download+upload: ${err}`);
      }
    }

    // Fallback: download, upload to new path, delete old
    try {
      const data = await this.provider.download(fromPath);
      await this.provider.upload(toPath, data);
      await this.provider.delete(fromPath);
      return true;
    } catch (err) {
      logError(`Failed to move attachment ${oldCloudPath} → ${newCloudPath}`, err);
      return false;
    }
  }

  /**
   * Reorganize ALL existing attachments on cloud based on current settings.
   * Goes through every entry in the manifest, resolves the new cloud path,
   * and moves files whose path has changed.
   * Returns the count of files moved.
   */
  async reorganizeAttachments(): Promise<number> {
    if (!this.manifest) await this.loadManifest();
    if (!this.manifest) return 0;

    const libraryID = Zotero.Libraries.userLibraryID;
    let movedCount = 0;
    let failedCount = 0;
    transferMonitor.beginRun(
      "Reorganizing attachments", Object.keys(this.manifest.files).length, false,
    );

    for (const [hash, entry] of Object.entries(this.manifest.files)) {
      transferMonitor.skipFile();

      // Find the Zotero item associated with this hash
      const item = await this.findItemByHash(hash, libraryID);
      if (!item) {
        log(`No Zotero item found for hash ${hash.slice(0, 12)}..., skipping`);
        continue;
      }

      let newCloudPath: string;
      try {
        newCloudPath = this.resolveCloudPath(item);
      } catch {
        continue;
      }

      const oldCloudPath = entry.cloudPath;
      if (!oldCloudPath || oldCloudPath === newCloudPath) continue;

      const moved = await this.moveAttachment(oldCloudPath, newCloudPath);
      if (moved) {
        entry.cloudPath = newCloudPath;
        movedCount++;
        log(`Reorganized: ${oldCloudPath} → ${newCloudPath}`);
      } else {
        failedCount++;
      }
    }

    if (movedCount > 0) {
      await this.saveManifest();
    }

    transferMonitor.endRun();
    log(`Reorganization complete: ${movedCount} files moved, ${failedCount} failed`);
    if (failedCount > 0) {
      throw new Error(tr("zotcloud-reorganize-failed", { failed: failedCount, moved: movedCount }));
    }
    return movedCount;
  }

  /** Find a Zotero attachment item that matches a given file hash */
  private async findItemByHash(hash: string, libraryID: number): Promise<any | null> {
    try {
      const items = await Zotero.Items.getAll(libraryID);
      for (const item of items) {
        if (!item.isAttachment()) continue;
        try {
          const path = await item.getFilePathAsync();
          if (!path) continue;
          const exists = await IOUtils.exists(path);
          if (!exists) continue;
          const itemHash = await computeFileHash(path);
          if (itemHash === hash) return item;
        } catch {
          continue;
        }
      }
    } catch {
      // Library access failed
    }
    return null;
  }

  // --- Cloud path resolution ---

  /**
   * Build a human-readable cloud path for an attachment based on user settings.
   * Returns a path relative to the cloudFolder, e.g. "attachments/Smith/2024/Smith 2024 - Title.pdf"
   */
  resolveCloudPath(item: any): string {
    const ext = this.getAttachmentExtension(item);
    const organization = (getPref("folderOrganization") || "none") as FolderOrganization;
    const pattern = getPref("filenamePattern") || "{firstauthor} {year} - {title}";
    const separator = getPref("filenameSeparator") || " ";
    const starredFolder = getPref("starredFolder") || "";
    const trashedFolder = getPref("trashedFolder") || "";

    // Get the parent item (attachment's parent holds the metadata)
    const parentItem = this.getParentItem(item);
    const meta = this.extractItemMetadata(parentItem || item);

    // Check special folders first
    if (trashedFolder && this.isItemTrashed(item, parentItem)) {
      const filename = this.buildFilename(pattern, separator, meta) + ext;
      return `attachments/${sanitize(trashedFolder)}/${sanitize(filename)}`;
    }

    if (starredFolder && this.isItemStarred(parentItem || item)) {
      const filename = this.buildFilename(pattern, separator, meta) + ext;
      return `attachments/${sanitize(starredFolder)}/${sanitize(filename)}`;
    }

    // Build folder path based on organization strategy
    const folderParts = this.buildFolderParts(organization, meta);
    const filename = this.buildFilename(pattern, separator, meta) + ext;

    const parts = ["attachments", ...folderParts, sanitize(filename)];
    return parts.join("/");
  }

  /**
   * Resolve cloud path for an item - public static helper for UI preview.
   * Takes raw metadata instead of a Zotero item.
   */
  static resolveCloudPathFromMetadata(
    meta: ItemMetadata,
    ext: string,
    organization: FolderOrganization,
    pattern: string,
    separator: string,
    starredFolder: string,
    trashedFolder: string,
    isStarred: boolean,
    isTrashed: boolean,
  ): string {
    if (trashedFolder && isTrashed) {
      const filename = AttachmentSync.buildFilenameStatic(pattern, separator, meta) + ext;
      return `attachments/${sanitize(trashedFolder)}/${sanitize(filename)}`;
    }

    if (starredFolder && isStarred) {
      const filename = AttachmentSync.buildFilenameStatic(pattern, separator, meta) + ext;
      return `attachments/${sanitize(starredFolder)}/${sanitize(filename)}`;
    }

    const folderParts = AttachmentSync.buildFolderPartsStatic(organization, meta);
    const filename = AttachmentSync.buildFilenameStatic(pattern, separator, meta) + ext;
    const parts = ["attachments", ...folderParts, sanitize(filename)];
    return parts.join("/");
  }

  private buildFolderParts(organization: FolderOrganization, meta: ItemMetadata): string[] {
    return AttachmentSync.buildFolderPartsStatic(organization, meta);
  }

  private static buildFolderPartsStatic(organization: FolderOrganization, meta: ItemMetadata): string[] {
    switch (organization) {
      case "author":
        return [sanitize(meta.firstAuthor || "Unknown")];
      case "year":
        return [sanitize(meta.year || "Unknown")];
      case "itemtype":
        return [sanitize(meta.itemType || "Unknown")];
      case "journal":
        return [sanitize(meta.journal || "Unknown")];
      case "author-year":
        return [sanitize(meta.firstAuthor || "Unknown"), sanitize(meta.year || "Unknown")];
      case "year-author":
        return [sanitize(meta.year || "Unknown"), sanitize(meta.firstAuthor || "Unknown")];
      case "none":
      default:
        return [];
    }
  }

  private buildFilename(pattern: string, separator: string, meta: ItemMetadata): string {
    return AttachmentSync.buildFilenameStatic(pattern, separator, meta);
  }

  private static buildFilenameStatic(pattern: string, separator: string, meta: ItemMetadata): string {
    // Replace separator between tags — the separator is used instead of spaces between tag values
    let result = pattern;

    result = result.replace(/\{authors\}/g, meta.authors || "Unknown");
    result = result.replace(/\{firstauthor\}/g, meta.firstAuthor || "Unknown");
    result = result.replace(/\{lastauthor\}/g, meta.lastAuthor || "Unknown");
    result = result.replace(/\{year\}/g, meta.year || "Unknown");
    result = result.replace(/\{title\}/g, truncate(meta.title || "Untitled", 100));
    result = result.replace(/\{titleshort\}/g, truncate(meta.titleShort || "Untitled", 50));
    result = result.replace(/\{journal\}/g, meta.journal || "Unknown");
    result = result.replace(/\{filename\}/g, meta.originalFilename || "file");
    result = result.replace(/\{itemtype\}/g, meta.itemType || "Unknown");

    // Apply separator — replace spaces between resolved tag values
    if (separator !== " ") {
      result = result.replace(/ /g, separator);
    }

    return sanitize(result);
  }

  private getAttachmentExtension(item: any): string {
    try {
      const contentType = item.attachmentContentType || "";
      const path = item.attachmentFilename || "";
      const dot = path.lastIndexOf(".");
      if (dot >= 0) return path.slice(dot);
      // Fallback from content type
      if (contentType.includes("pdf")) return ".pdf";
      if (contentType.includes("html")) return ".html";
      return "";
    } catch {
      return "";
    }
  }

  private getParentItem(item: any): any | null {
    try {
      if (item.parentItemID) {
        return Zotero.Items.get(item.parentItemID);
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Extract metadata from a Zotero item for path building */
  extractItemMetadata(item: any): ItemMetadata {
    const creators = item.getCreators?.() || [];
    const lastNames = creators
      .filter((c: any) => c.creatorTypeID === Zotero.CreatorTypes.getID("author") || creators.length <= 1)
      .map((c: any) => c.lastName || c.firstName || "");

    let title = "";
    try { title = item.getField?.("title") || ""; } catch { /* */ }

    let year = "";
    try {
      const date = item.getField?.("date") || "";
      const match = date.match(/\d{4}/);
      if (match) year = match[0];
    } catch { /* */ }

    let journal = "";
    try {
      journal = item.getField?.("publicationTitle") || item.getField?.("journalAbbreviation") || "";
    } catch { /* */ }

    let itemType = "";
    try { itemType = Zotero.ItemTypes.getName(item.itemTypeID) || ""; } catch { /* */ }

    let originalFilename = "";
    try { originalFilename = item.attachmentFilename || ""; } catch { /* */ }

    // Build titleShort: remove function words, cap at 50 chars
    const titleWords = title.split(/\s+/).filter((w: string) => !FUNCTION_WORDS.has(w.toLowerCase()));
    const titleShort = titleWords.join(" ");

    return {
      authors: lastNames.join(", ") || "Unknown",
      firstAuthor: lastNames[0] || "Unknown",
      lastAuthor: lastNames[lastNames.length - 1] || "Unknown",
      year: year || "Unknown",
      title: title || "Untitled",
      titleShort: titleShort || "Untitled",
      journal: journal || "Unknown",
      itemType: itemType || "Unknown",
      originalFilename,
    };
  }

  private isItemTrashed(item: any, parentItem: any | null): boolean {
    try {
      return item.deleted || (parentItem && parentItem.deleted) || false;
    } catch {
      return false;
    }
  }

  private isItemStarred(item: any): boolean {
    try {
      const tags = item.getTags?.() || [];
      return tags.some((t: any) => t.tag === "⭐" || t.tag === "starred" || t.tag === "favorite");
    } catch {
      return false;
    }
  }

  // --- Helpers ---

  private async getAttachmentPath(item: any): Promise<string | null> {
    try {
      return await item.getFilePathAsync();
    } catch {
      return null;
    }
  }

  /** Get Zotero's storage directory for an item key */
  private getStorageDir(itemKey: string): string {
    const dataDir = Zotero.DataDirectory.dir;
    return PathUtils.join(dataDir, "storage", itemKey);
  }

  private getFileExtension(path: string): string {
    const dot = path.lastIndexOf(".");
    return dot >= 0 ? path.slice(dot) : "";
  }

  private getFileName(path: string): string {
    const sep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return sep >= 0 ? path.slice(sep + 1) : path;
  }

  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }
}
