import { CloudProvider } from "../providers/provider";
import { StateManager } from "./state-manager";
import { computeFileHash, computeHash } from "../crypto/hashing";
import { CancelToken, TransferCancelledError, transferMonitor } from "./transfer-monitor";
import {
  cancellable, cancellableDelay, classifyFailure, errorMessage, FailureKind, isNotFoundError, LocalDiskError,
  MAX_WAIT_IN_RUN_MS, PoolPlace,
  retryAfter, runPool, withRetry,
} from "../utils/transfer";
import { NotFoundError, PermanentError } from "../utils/errors";
import { log, logError } from "../utils/logger";
import { getPref } from "../utils/prefs";
import { tr } from "../utils/l10n";
import { clearTooLarge, reportTooLarge } from "../utils/skipped";
import { localFileName, sanitize } from "../utils/file-names";
import { generateUUID } from "../utils/uuid";
import {
  addOwner, allPaths, AttachmentManifest, CompanionFile, companionPath, dropOldPath, endMove, entryPath, isMarked, isTaken,
  ManifestEntry, ManifestStore, olderVersions, ownersOf, recordReplacement, samePathKey, setPath,
} from "./attachment-manifest";
import { FileState, LocalFile, statFile } from "./file-state";
import { isUnloaded, loadLibrary, titleOf } from "./library-data";
import { PendingUpload, PendingUploads } from "./pending-uploads";
import { MAX_PARALLEL_TRANSFERS, transferSlots } from "./queue-manager";
import { FileMetadata } from "./types";
import { safeRelative } from "../utils/remote-path";

/**
 * AttachmentSync handles upload/download of attachment files (PDFs, snapshots, etc.)
 * to/from cloud storage.
 *
 * Strategy:
 * - Files stored on cloud as /ZotCloud/attachments/{name}, by the file organization settings
 * - attachments/_manifest.json (see attachment-manifest.ts) maps content hashes to files and items
 * - The same content is uploaded once
 * - An upload counts only after the cloud reports the right size and the manifest lists it
 * - A download counts only after its content was verified
 * - Nothing here deletes a cloud file; see cloud-plan.ts
 */

/** Give up on the run after this many files in a row fail (server down). */
const MAX_CONSECUTIVE_FAILURES = 6;
/** So many refused attempts without a success between them may let other files go first. */
const MAX_LENT_IN_A_ROW = 3;
/** The manifest is written once per this many files, or this often. */
const MANIFEST_BATCH_FILES = 25;
const MANIFEST_BATCH_MS = 15000;
const RETRY_MOVES_MS = 60 * 60 * 1000;
/** Leave this much room on the disk. */
const DISK_RESERVE_BYTES = 50 * 1024 * 1024;

/**
 * - done: downloaded, or already present with the same or a newer content
 * - kept-local: a linked file, left alone
 * - conflict: this copy and the one in the cloud were both changed; both are kept
 * - removed: erased from the cloud by an explicit cleanup
 * - unavailable: the cloud manifest does not list this file (yet)
 */
export type DownloadOutcome = "done" | "kept-local" | "conflict" | "removed" | "unavailable";

export interface DownloadJob {
  item: any;
  hash: string;
}

/** A failure with what to do about it. */
export interface TransferFailure {
  error: Error;
  kind: FailureKind;
  retryAfterMs: number;
}

export interface DownloadSummary {
  done: number;
  failed: number;
  cancelled: boolean;
  /** Set when the whole run stopped: sign-in needed, disk full or the server is unreachable. */
  stoppedBy?: Error;
}

type Pause = ((ms: number, err: unknown) => Promise<void>) & { ready: () => Promise<void> };

export interface UploadJob {
  item: any;
  entry: PendingUpload;
}

export type UploadOutcome =
  | { status: "done"; hash: string; sent: boolean }
  | { status: "skipped"; reason: "no-file" | "too-large" }
  | { status: "failed"; failure: TransferFailure };

export interface UploadSummary {
  /** Verified in the cloud and listed, including files that were there already. */
  done: number;
  tooLarge: number;
  noFile: number;
  failed: number;
  cancelled: boolean;
  stoppedBy?: Error;
}

/** Folder organization strategies */
type FolderOrganization = "none" | "author" | "year" | "itemtype" | "journal" | "author-year" | "year-author";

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

/** Truncate a string to maxLen characters */
function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen).trimEnd();
}

/** The user stopped this one file. It waits for Retry failed. */
export class CancelledFileError extends PermanentError {
  constructor() {
    super("Cancelled by you");
    this.name = "CancelledFileError";
  }
}

/** "a/b.pdf" → "a/b-1a2b3c4d.pdf" */
function withSuffix(path: string, suffix: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? `${path.slice(0, dot)}-${suffix}${path.slice(dot)}` : `${path}-${suffix}`;
}

/**
 * Names for a new file. Part of its hash is always in the name: two devices
 * that upload different files called "Smith 2020 - Title.pdf" at the same
 * moment cannot see each other, and few services can refuse to overwrite.
 */
function namesFor(wanted: string, hash: string): string[] {
  return [withSuffix(wanted, hash.slice(0, 8)), withSuffix(wanted, hash)];
}

/** The path without what namesFor() or choosePath() added. */
function withoutSuffix(path: string, hash: string): string {
  return path.replace(new RegExp(`-${hash.slice(0, 8)}(${hash.slice(8)}|-[0-9a-f]{8})?(?=(\\.[^./]*)?$)`), "");
}

/** https://www.dropbox.com/developers/reference/content-hash */
export async function dropboxContentHash(path: string): Promise<string> {
  const BLOCK = 4 * 1024 * 1024;
  const digests: Uint8Array[] = [];
  for (let offset = 0; ;) {
    const block: Uint8Array = await IOUtils.read(path, { offset, maxBytes: BLOCK });
    if (block.byteLength) digests.push(new Uint8Array(await crypto.subtle.digest("SHA-256", block as BufferSource)));
    offset += block.byteLength;
    if (block.byteLength < BLOCK) break;
  }
  const all = new Uint8Array(digests.length * 32);
  digests.forEach((digest, i) => all.set(digest, i * 32));
  return computeHash(all);
}


/** Listings of the folders one run writes to. */
class CloudDirectories {
  private listings = new Map<string, Promise<Map<string, FileMetadata>>>();

  constructor(private provider: CloudProvider, private cloudFolder: string) {}

  private list(directory: string): Promise<Map<string, FileMetadata>> {
    let listing = this.listings.get(directory);
    if (!listing) {
      listing = this.provider.list(`${this.cloudFolder}/${directory}`).then(
        files => new Map(files.map(f => [samePathKey(f.name), f])),
        (err) => {
          if (err instanceof NotFoundError) return new Map();
          this.listings.delete(directory); // unknown: ask again next time
          throw err;
        },
      );
      this.listings.set(directory, listing);
    }
    return listing;
  }

  async find(path: string): Promise<FileMetadata | undefined> {
    const slash = path.lastIndexOf("/");
    return (await this.list(path.slice(0, slash))).get(samePathKey(path.slice(slash + 1)));
  }

  /** The file is there with this size. A server that reports no sizes gets the benefit of the doubt. */
  async has(path: string, size: number): Promise<boolean> {
    const file = await this.find(path);
    return !!file && !file.isDirectory && file.name === path.slice(path.lastIndexOf("/") + 1) &&
      (file.size === size || file.size === 0);
  }

  async add(path: string, size: number): Promise<void> {
    const slash = path.lastIndexOf("/");
    const name = path.slice(slash + 1);
    (await this.list(path.slice(0, slash))).set(samePathKey(name), {
      name, path: `${this.cloudFolder}/${path}`, size, lastModified: "", isDirectory: false,
    });
  }
}

interface ManifestChange {
  change: (manifest: AttachmentManifest) => boolean;
  listed: () => Promise<void>;
  failed: (err: Error) => Promise<void>;
}

/** Collects manifest changes of a run and writes many of them at once. */
class ManifestBatch {
  private waiting: ManifestChange[] = [];
  private firstAt = 0;
  private writing: Promise<void> = Promise.resolve();

  constructor(private store: ManifestStore) {}

  async add(change: ManifestChange): Promise<void> {
    if (this.waiting.length === 0) this.firstAt = Date.now();
    this.waiting.push(change);
    if (this.waiting.length >= MANIFEST_BATCH_FILES || Date.now() - this.firstAt >= MANIFEST_BATCH_MS) {
      await this.flush();
    }
  }

  flush(): Promise<void> {
    this.writing = this.writing.then(async () => {
      const changes = this.waiting;
      this.waiting = [];
      if (!changes.length) return;
      let error: Error | null = null;
      try {
        // Not cancellable: these files are complete and only have to be listed.
        await withRetry(() => this.store.update((manifest) => {
          let changed = false;
          for (const { change } of changes) changed = change(manifest) || changed;
          return changed;
        }), new CancelToken());
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err));
      }
      for (const { listed, failed } of changes) await (error ? failed(error) : listed());
    });
    return this.writing;
  }
}

function failureOf(err: unknown): TransferFailure {
  const error = err instanceof Error ? err : new Error(String(err));
  return { error, kind: classifyFailure(error), retryAfterMs: retryAfter(error) };
}

export class AttachmentSync {
  private provider: CloudProvider;
  private stateManager: StateManager;
  private cloudFolder: string;
  private connection: string;
  readonly manifests: ManifestStore;
  private nextMoves = 0;
  private allFiles: { at: number; files: Array<{ path: string; size: number }> } | null = null;

  constructor(
    provider: CloudProvider,
    stateManager: StateManager,
    cloudFolder: string,
    connection = "default",
  ) {
    this.provider = provider;
    this.stateManager = stateManager;
    this.cloudFolder = cloudFolder;
    this.connection = connection;
    this.manifests = new ManifestStore(provider, cloudFolder, connection);
  }

  get deviceId(): string {
    return this.stateManager.deviceId;
  }

  static uploadKey(connection: string, libraryID: number, itemKey: string): string {
    return `upload:${connection}:${libraryID}:${itemKey}`;
  }

  static downloadKey(connection: string, libraryID: number, itemKey: string): string {
    return `download:${connection}:${libraryID}:${itemKey}`;
  }

  private refusedInARow = 0;

  /**
   * Run a transfer in a slot. `pause` is for the time before a retry: the slot
   * and the place in the run go to other files. Not if the service itself names
   * a time (429, Retry-After), then this connection starts nothing until it is
   * over; and not if nothing gets through, more files would only fail as well.
   */
  private inSlot<T>(token: CancelToken, place: PoolPlace, transfer: (pause: Pause) => Promise<T>): Promise<T> {
    return transferSlots.run(this.connection, token, async (slot) => {
      try {
        const result = await transfer(Object.assign(async (ms: number, err: unknown) => {
          const asked = retryAfter(err);
          if (asked) transferSlots.throttle(this.connection, asked);
          slot.release(); // other connections may use it
          const wait = () => cancellableDelay(ms, token);
          await (asked || ++this.refusedInARow > MAX_LENT_IN_A_ROW ? wait() : place.pause(wait));
          await slot.acquire();
        }, { ready: () => slot.recheck() }));
        this.refusedInARow = 0;
        return result;
      } catch (err) {
        // Before the slot is free for the next file.
        if (retryAfter(err)) transferSlots.throttle(this.connection, retryAfter(err));
        throw err;
      }
    });
  }

  // --- Upload ---

  /**
   * Upload one attachment now, if not already in the cloud. Returns the hash if
   * it is there, or null if it was skipped or failed (then it stays queued).
   */
  async uploadAttachment(item: any, token = new CancelToken()): Promise<string | null> {
    if (!item.isAttachment() || !getPref("syncAttachments")) return null;
    await PendingUploads.add(this.connection, item.libraryID, item.key);
    const entry = (await PendingUploads.get(this.connection, item.libraryID, item.key))!;
    let hash: string | null = null;
    const summary = await this.uploadAll([{ item, entry }], async (_job, outcome) => {
      if (outcome.status === "done") hash = outcome.hash;
    }, token);
    if (summary.cancelled) throw new TransferCancelledError();
    return hash;
  }

  /**
   * Upload files, a few at a time. Every step is recorded in the queue first,
   * so a crash anywhere continues at the next run without sending a finished
   * file again. onResult is called when the queue row has been updated.
   */
  async uploadAll(
    jobs: UploadJob[],
    onResult: (job: UploadJob, outcome: UploadOutcome) => Promise<void>,
    token: CancelToken,
  ): Promise<UploadSummary> {
    const summary: UploadSummary = { done: 0, tooLarge: 0, noFile: 0, failed: 0, cancelled: false };
    if (jobs.length === 0) return summary;

    transferMonitor.beginRun("Uploading attachments", jobs.length, true);
    try {
      const files = (await withRetry(() => this.manifests.read(), token)).files;
      const run = {
        files,
        directories: new CloudDirectories(this.provider, this.cloudFolder),
        /** Paths taken by this run, and contents on their way. */
        reserved: new Map<string, string>(),
        inFlight: new Map<string, Promise<unknown>>(),
        batch: new ManifestBatch(this.manifests),
        moves: new Map<string, string>(),
      };
      let consecutiveFailures = 0;
      this.refusedInARow = 0;

      const fail = async (job: UploadJob, err: unknown): Promise<TransferFailure> => {
        const failure = failureOf(err);
        summary.failed++;
        await PendingUploads.postpone(job.entry, errorMessage(failure.error), {
          permanent: failure.kind === "permanent", retryAfterMs: failure.retryAfterMs,
        });
        await onResult(job, { status: "failed", failure });
        return failure;
      };

      await runPool(jobs, MAX_PARALLEL_TRANSFERS, async (job, place) => {
        if (token.cancelled) return false;
        const { item, entry } = job;
        const key = AttachmentSync.uploadKey(this.connection, item.libraryID, item.key);
        const name = titleOf(item);
        let transfer: number | null = null;
        const own = token.child();
        try {
          const local = await this.readForUpload(item);
          if (typeof local === "string") {
            if (local === "too-large") summary.tooLarge++;
            else summary.noFile++;
            await PendingUploads.remove(entry);
            transferMonitor.clearFailure(key);
            transferMonitor.skipFile();
            await onResult(job, { status: "skipped", reason: local });
            return true;
          }

          // The same content twice in one run: the second only adds its owner.
          while (run.inFlight.has(local.hash)) await run.inFlight.get(local.hash)!.catch(() => {});
          let sent = false;
          const work = (async () => {
            // A file marked for removal can disappear at any moment: send an own copy.
            const known = run.files[local.hash];
            const marked = known && isMarked(known) ? allPaths(local.hash, known) : [];
            if (known && !marked.length && await run.directories.has(entryPath(local.hash, known), known.size)) {
              return entryPath(local.hash, known);
            }
            if (entry.state === "sent" && entry.hash === local.hash && entry.cloudPath && !marked.includes(entry.cloudPath) &&
                await run.directories.has(entry.cloudPath, local.size)) return entry.cloudPath;
            const path = await this.choosePath(item, local, entry, run);
            transfer = transferMonitor.startFile(name, () => own.token.cancel());
            const id = transfer;
            log(`Uploading attachment ${item.key} → ${path} (${this.formatSize(local.size)})`);
            await this.inSlot(own.token, place, async (pause) => {
              await PendingUploads.mark(entry, "sending", local.hash, path);
              await this.send(path, local.path, local, own.token, name, pause,
                loaded => transferMonitor.progressFile(id, loaded, local.size));
              await PendingUploads.mark(entry, "sent", local.hash, path);
            });
            sent = true;
            await run.directories.add(path, local.size);
            return path;
          })();
          run.inFlight.set(local.hash, work);
          let cloudPath: string;
          let companions: CompanionFile[];
          try {
            cloudPath = await work;
            companions = await this.sendCompanions(item, local, run.files, run.directories, own.token, place);
          } finally {
            run.inFlight.delete(local.hash);
          }

          const previous = await FileState.synced(this.connection, item.libraryID, item.key);
          const uploadedAt = new Date().toISOString();
          let withdrawn = false;
          const change = ({ files }: Pick<AttachmentManifest, "files">) => {
            // Marked for removal or removed since this run read the list.
            const now = files[local.hash];
            withdrawn = !sent && !!now && isMarked(now) && allPaths(local.hash, now).includes(cloudPath);
            withdrawn ||= !sent && !now && entry.cloudPath !== cloudPath;
            return !withdrawn &&
              this.listUpload(files, item, local, cloudPath, companions, previous?.hash, uploadedAt, sent);
          };
          change(run); // so that the next files of this run see it
          this.planMove(item, local.hash, run.files, run.moves);
          if (transfer !== null) transferMonitor.finishFile(transfer, key);
          else transferMonitor.skipFile();
          transfer = null;

          await run.batch.add({
            change,
            listed: async () => {
              if (withdrawn) {
                const err = new Error("The file in the cloud was just given up for removal; it will be sent again");
                await fail(job, err);
                transferMonitor.setFailure(key, `${name}: ${errorMessage(err)}`);
                return;
              }
              summary.done++;
              transferMonitor.clearFailure(key);
              const origin = sent || previous?.hash !== local.hash
                ? (sent || run.files[local.hash].uploadedBy === this.stateManager.deviceId ? "local" : "remote")
                : previous.origin;
              await FileState.setSynced(this.connection, item.libraryID, item.key, { hash: local.hash, origin });
              await PendingUploads.remove(entry);
              await onResult(job, { status: "done", hash: local.hash, sent });
            },
            failed: async (err) => {
              // The file itself is in the cloud; the next run only lists it.
              if (err instanceof TransferCancelledError) {
                summary.cancelled = true;
                return;
              }
              await fail(job, err);
              transferMonitor.setFailure(key, `${name}: ${errorMessage(err)}`);
            },
          });
          consecutiveFailures = 0;
          return !token.cancelled;
        } catch (caught) {
          let err = caught;
          if (err instanceof TransferCancelledError) {
            if (token.cancelled || !own.token.cancelled) {
              if (transfer !== null) transferMonitor.abandonFile(transfer);
              summary.cancelled = true;
              return false;
            }
            err = new CancelledFileError();
          }
          const failure = await fail(job, err);
          const text = errorMessage(failure.error);
          if (transfer !== null) transferMonitor.finishFile(transfer, key, text);
          else { transferMonitor.setFailure(key, `${name}: ${text}`); transferMonitor.skipFile(); }
          if (failure.retryAfterMs) transferSlots.throttle(this.connection, failure.retryAfterMs);
          if (err instanceof CancelledFileError) return true;
          if (failure.kind === "auth" || failure.kind === "blocked" || failure.retryAfterMs > MAX_WAIT_IN_RUN_MS ||
              ++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            summary.stoppedBy = failure.error;
          }
          return !summary.stoppedBy;
        } finally {
          own.release();
        }
      });
      await run.batch.flush();
      if (token.cancelled) summary.cancelled = true;
      if (run.moves.size && !summary.cancelled && !summary.stoppedBy) await this.moveFiles(run.moves);
    } catch (err) {
      if (!(err instanceof TransferCancelledError)) throw err;
      summary.cancelled = true;
    } finally {
      transferMonitor.endRun();
    }
    return summary;
  }

  /** The file to upload, or why there is nothing to upload. */
  private async readForUpload(item: any): Promise<LocalFile | "no-file" | "too-large"> {
    const path = await this.getAttachmentPath(item);
    // Missing is not deleted: it may be on a disk that is not connected now.
    if (!path || !await IOUtils.exists(path)) return "no-file";
    const maxSize = getPref("maxAttachmentSize") || 0; // 0 = no limit
    const { size } = await statFile(path);
    if (maxSize > 0 && size > maxSize) {
      transferMonitor.record("info",
        `${titleOf(item)}: not uploaded, larger than the limit in Settings (${this.formatSize(size)})`);
      reportTooLarge(item, size);
      return "too-large";
    }
    clearTooLarge(item);
    const local = await FileState.read(item.libraryID, item.key, path);
    await FileState.setLocal(item.libraryID, item.key, local);
    return local;
  }

  /** A path where nothing can be overwritten, not even a file the manifest does not know. */
  private async choosePath(
    item: any, local: LocalFile, entry: PendingUpload,
    run: { files: AttachmentManifest["files"]; directories: CloudDirectories; reserved: Map<string, string> },
  ): Promise<string> {
    let wanted: string;
    try {
      wanted = this.provider.encrypted
        ? `attachments/${local.hash}${/\.\w{1,10}$/.exec(local.path)?.[0] || ""}` : this.resolveCloudPath(item);
    } catch (err) {
      // Fallback to flat hash-based path if metadata extraction fails
      wanted = `attachments/${local.hash}${this.getFileExtension(local.path)}`;
      log(`resolveCloudPath failed for ${item.key}, using hash fallback: ${err}`);
    }
    // An interrupted attempt may have left part of this very file there.
    const ownPartial = entry.state !== "queued" && entry.hash === local.hash ? entry.cloudPath : null;
    const known = run.files[local.hash];
    const marked = known && isMarked(known) ? allPaths(local.hash, known) : [];
    const lost = known && !marked.length ? entryPath(local.hash, known) : null;
    const candidates = [ownPartial, lost, ...namesFor(wanted, local.hash)];
    const another = withSuffix(wanted, `${local.hash.slice(0, 8)}-${generateUUID().slice(0, 8)}`);
    if (marked.length) candidates.push(another);
    for (const path of candidates) {
      if (!path || marked.includes(path)) continue;
      const mayExist = path === ownPartial || path === lost;
      if (!mayExist && await run.directories.find(path)) continue;
      if (isTaken(run.files, path, local.hash)) continue;
      const reservedBy = run.reserved.get(samePathKey(path));
      if (reservedBy && reservedBy !== local.hash) continue;
      run.reserved.set(samePathKey(path), local.hash);
      return path;
    }
    // Only a leftover of this same content can be at a path with its full hash.
    return marked.length ? another : withSuffix(wanted, local.hash);
  }

  /** Send one file and check what arrived. */
  private async send(
    path: string, localPath: string, file: { hash: string; size: number }, token: CancelToken, name: string, pause: Pause,
    onProgress?: (loaded: number) => void,
  ): Promise<void> {
    const remotePath = `${this.cloudFolder}/${path}`;
    await withRetry(async () => {
      if (this.provider.uploadFile) {
        await cancellable(this.provider.uploadFile(remotePath, localPath, { token, onProgress, ready: pause.ready }), token);
      } else {
        const data: Uint8Array = await IOUtils.read(localPath);
        // What is sent is what was hashed, whatever happens to the file meanwhile.
        if (await computeHash(data) !== file.hash) throw new Error("The file changed during the upload");
        await pause.ready();
        await cancellable(this.provider.upload(remotePath, data.buffer as ArrayBuffer, { token, onProgress, ready: pause.ready }), token);
      }
      await this.verifyUpload(remotePath, localPath, file, token);
    }, token, (attempt, err) =>
      transferMonitor.record("info", `${name}: retry ${attempt} after: ${errorMessage(err)}`), pause);
    // A file streamed from the disk may have been edited meanwhile.
    if (this.provider.uploadFile && await computeFileHash(localPath) !== file.hash) {
      throw new Error("The file changed during the upload");
    }
  }

  private async verifyUpload(
    remotePath: string, localPath: string, file: { hash: string; size: number }, token: CancelToken,
  ): Promise<void> {
    let info: FileMetadata;
    try {
      info = await this.provider.getFileInfo(remotePath);
    } catch (err) {
      if (isNotFoundError(err)) throw new Error("The upload was accepted but the file is not in the cloud");
      throw err;
    }
    if (info.size === 0 && file.size > 0) {
      // Empty, or a server that reports no sizes: only the content can tell.
      const data = await this.provider.download(remotePath, { token });
      if (await computeHash(new Uint8Array(data)) !== file.hash) throw new Error("Incomplete upload");
      return;
    }
    if (info.size !== file.size) {
      throw new Error(`Incomplete upload (${info.size} of ${file.size} bytes in the cloud)`);
    }
    if (info.sha256 && info.sha256.toLowerCase() !== file.hash) throw new Error("The cloud stored a different content");
    if (info.dropboxHash && info.dropboxHash !== await dropboxContentHash(localPath)) {
      throw new Error("The cloud stored a different content");
    }
  }

  /** Files next to the page of a web snapshot (images, styles), as Zotero stores them. */
  private async companionsOf(item: any, mainPath: string): Promise<Array<{ name: string; path: string }>> {
    if (item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_IMPORTED_URL) return [];
    const root = this.getStorageDir(item.key);
    const found: Array<{ name: string; path: string }> = [];
    const visit = async (directory: string, prefix: string): Promise<void> => {
      for (const path of await IOUtils.getChildren(directory)) {
        const name = PathUtils.filename(path);
        if (name.startsWith(".") || path === mainPath) continue; // caches of Zotero, temporary files
        if ((await IOUtils.stat(path)).type === "directory") await visit(path, `${prefix}${name}/`);
        else found.push({ name: prefix + name, path });
      }
    };
    await visit(root, "");
    return found;
  }

  private async sendCompanions(
    item: any, local: LocalFile, files: AttachmentManifest["files"], directories: CloudDirectories, token: CancelToken,
    place: PoolPlace,
  ): Promise<CompanionFile[]> {
    const listed: CompanionFile[] = [];
    for (const { name, path } of await this.companionsOf(item, local.path)) {
      const { size } = await statFile(path);
      const hash = await computeFileHash(path);
      const target = companionPath(hash);
      if (!await directories.has(target, size)) {
        await this.inSlot(token, place, pause => this.send(target, path, { hash, size }, token, name, pause));
        await directories.add(target, size);
      }
      listed.push({ name, hash, size });
    }
    return listed;
  }

  /** Put an uploaded file into the manifest. Returns whether that changed it. */
  private listUpload(
    files: AttachmentManifest["files"], item: any, local: LocalFile, cloudPath: string,
    companions: CompanionFile[], previous: string | undefined, uploadedAt: string, sent: boolean,
  ): boolean {
    let changed = false;
    let entry = files[local.hash];
    if (!entry) {
      entry = files[local.hash] = {
        originalName: this.getFileName(local.path),
        size: local.size,
        uploadedBy: this.stateManager.deviceId,
        uploadedAt,
        extension: this.getFileExtension(local.path),
        cloudPath,
        itemKey: item.key,
        itemKeys: [item.key],
        parentItemKey: item.parentKey || undefined,
      };
      changed = true;
    } else {
      changed = addOwner(entry, item.key);
      if (sent && entryPath(local.hash, entry) !== cloudPath) {
        setPath(local.hash, entry, cloudPath);
        changed = true;
      }
    }
    if (companions.length && JSON.stringify(entry.companions?.[item.key]) !== JSON.stringify(companions)) {
      entry.companions = { ...entry.companions, [item.key]: companions };
      changed = true;
    }
    if (previous && previous !== local.hash && !olderVersions(files, local.hash, item.key).includes(previous)) {
      recordReplacement(files, local.hash, previous, item.key);
      changed = true;
    }
    return changed;
  }

  // --- Download ---

  /**
   * What to do with a local file whose content differs from the one asked for.
   * It is replaced only if that cannot lose anything the user wrote.
   */
  private async compareVersions(
    item: any, localHash: string, hash: string, files: AttachmentManifest["files"],
  ): Promise<"replace" | "newer-here" | "conflict"> {
    const older = (h: string) => olderVersions(files, h, item.key);
    if (older(localHash).includes(hash)) return "newer-here";
    if (older(hash).includes(localHash)) return "replace";
    const synced = await FileState.synced(this.connection, item.libraryID, item.key);
    // Edited here since the last sync, or its bytes are nowhere else.
    if (synced?.hash !== localHash || !files[localHash]) return "conflict";
    const isNewer = (files[hash].uploadedAt || "") > (files[localHash].uploadedAt || "");
    // Uploaded by 0.1.11, which does not say what it replaced.
    const unordered = !files[hash].supersedes?.[item.key] && !files[localHash].supersedes?.[item.key];
    if (synced.origin === "remote" || unordered) return isNewer ? "replace" : "newer-here";
    return "conflict";
  }

  /**
   * Download one attachment by hash and link it to its Zotero item.
   * Throws on failure; the content is verified before anything is written.
   */
  private async downloadAttachment(
    { item, hash }: DownloadJob, { files, purged }: AttachmentManifest, runToken: CancelToken, place: PoolPlace,
  ): Promise<DownloadOutcome> {
    const label = titleOf(item);
    const entry = files[hash];
    if (!entry && purged?.[hash]) {
      transferMonitor.record("info", `${label}: its file was removed from the cloud by a cleanup`);
      transferMonitor.skipFile();
      return "removed";
    }
    if (!entry) {
      transferMonitor.record("info", `${label}: not in the cloud yet, will check again`);
      transferMonitor.skipFile();
      return "unavailable";
    }
    const synced = (origin: "local" | "remote") =>
      FileState.setSynced(this.connection, item.libraryID, item.key, { hash, origin });

    // A linked file lives where the user put it, maybe on a disk that is not
    // connected now. Pointing it at Zotero storage would break the link.
    if (item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE) {
      log(`Attachment ${item.key} is a linked file; leaving its path alone`);
      transferMonitor.skipFile();
      return "kept-local";
    }

    const localPath = await this.getAttachmentPath(item) || await this.findRenamed(item, entry, hash);
    let replace: string | null = null;
    let companionsOnly = false;
    if (localPath && await IOUtils.exists(localPath)) {
      const local = await FileState.read(item.libraryID, item.key, localPath);
      await FileState.setLocal(item.libraryID, item.key, local);
      if (local.hash === hash) {
        if (!(await FileState.synced(this.connection, item.libraryID, item.key))) await synced("remote");
        if (!(await this.missingCompanions(item, entry)).length) {
          transferMonitor.skipFile();
          return "done";
        }
        companionsOnly = true;
      } else {
        const verdict = await this.compareVersions(item, local.hash, hash, files);
        if (verdict !== "replace") {
          transferMonitor.skipFile();
          if (verdict === "newer-here") return "done";
          transferMonitor.record("info", `${label}: changed here and on another device; both versions are kept`);
          await FileState.addConflict({
            connection: this.connection, libraryID: item.libraryID, itemKey: item.key,
            localHash: local.hash, remoteHash: hash,
          });
          return "conflict";
        }
        replace = local.hash;
      }
    }

    const own = runToken.child();
    const transfer = transferMonitor.startFile(label, () => own.token.cancel());
    const failureKey = AttachmentSync.downloadKey(this.connection, item.libraryID, item.key);
    log(`Downloading attachment ${item.key} (${this.formatSize(entry.size)})`);
    try {
      const wantedName = item.attachmentFilename || entry.originalName;
      const name = localFileName(wantedName, !!Zotero.isWin);
      const storageDir = this.getStorageDir(item.key);
      const targetPath = PathUtils.join(storageDir, name);
      await this.inSlot(own.token, place, async (pause) => {
        // Before spending the bandwidth.
        await this.checkFolder(storageDir, entry.size);
        for (const companion of await this.missingCompanions(item, entry)) {
          const target = PathUtils.join(storageDir, ...companion.name.split("/"));
          if (companion.name.includes("/")) {
            await IOUtils.makeDirectory(PathUtils.parent(target), { ignoreExisting: true });
          }
          await this.fetchVerified([companionPath(companion.hash)], companion, target, own.token, companion.name, { pause });
        }
        if (companionsOnly) return;
        const fetch = (paths: string[]) => this.fetchVerified(paths, { hash, size: entry.size }, targetPath, own.token, entry.originalName, {
          pause,
          onProgress: (loaded, total) => transferMonitor.progressFile(transfer, loaded, total || entry.size),
          mayReplace: replace !== null,
          beforeWriting: async () => {
            if (replace === null && await IOUtils.exists(targetPath)) {
              throw new Error("A file with this name appeared meanwhile");
            }
            if (replace !== null && localPath && await computeFileHash(localPath) !== replace) {
              throw new Error("The local file changed meanwhile");
            }
          },
        });
        try {
          await fetch(allPaths(hash, entry));
        } catch (err) {
          if (!isNotFoundError(err)) throw err;
          // The list names a former place (an old version of ZotCloud wrote it back).
          const paths = await this.unlistedCopies(files, entry.size);
          if (!paths.length) throw err;
          await fetch(paths).catch((other) => {
            throw other instanceof TransferCancelledError ? other : err;
          });
        }
      });
      if (!companionsOnly) {
        // The link is changed only when Zotero could not find the file otherwise.
        if (item.attachmentFilename !== name && item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_URL) {
          item.attachmentPath = `storage:${name}`;
          await item.saveTx({ skipNotifier: true });
        }
        await FileState.setLocal(item.libraryID, item.key, { hash, ...await statFile(targetPath) });
        await synced("remote");
      }
      transferMonitor.finishFile(transfer, failureKey);
      return "done";
    } catch (caught) {
      let err = caught;
      if (err instanceof TransferCancelledError && own.token.cancelled && !runToken.cancelled) {
        err = new CancelledFileError();
      }
      if (err instanceof TransferCancelledError) transferMonitor.abandonFile(transfer);
      else transferMonitor.finishFile(transfer, failureKey, errorMessage(err));
      throw err;
    } finally {
      own.release();
    }
  }

  /** Files under attachments/ that the list does not name and that have this size. */
  private async unlistedCopies(files: AttachmentManifest["files"], size: number): Promise<string[]> {
    if (size <= 0) return [];
    if (!this.allFiles || Date.now() - this.allFiles.at > 5 * 60 * 1000) {
      const found: Array<{ path: string; size: number }> = [];
      const visit = async (directory: string): Promise<void> => {
        for (const file of await this.provider.list(`${this.cloudFolder}/${directory}`)) {
          const path = `${directory}/${file.name}`;
          if (file.isDirectory) await visit(path);
          else found.push({ path, size: file.size });
        }
      };
      await visit("attachments");
      this.allFiles = { at: Date.now(), files: found };
    }
    const listed = new Set(Object.entries(files).flatMap(([hash, entry]) => allPaths(hash, entry)));
    return this.allFiles.files.filter(f => f.size === size && !listed.has(f.path)).map(f => f.path).slice(0, 10);
  }

  /**
   * Download to a temporary file in the same folder, check the content and only
   * then rename it: a cut transfer or an error page never becomes the file.
   */
  private async fetchVerified(
    paths: string[], file: { hash: string; size: number }, targetPath: string, token: CancelToken, name: string,
    options: { onProgress?: (loaded: number, total: number) => void; beforeWriting?: () => Promise<void>; mayReplace?: boolean; pause?: Pause } = {},
  ): Promise<void> {
    // Short on purpose: the name of the file may already be as long as the system allows.
    const tmpPath = PathUtils.join(PathUtils.parent(targetPath), `.zc-${generateUUID().slice(0, 8)}.part`);
    const mismatch = (got: string) =>
      new Error(`Content mismatch (got ${got.slice(0, 8)}, want ${file.hash.slice(0, 8)})`);
    const fetchFrom = (path: string) => withRetry(async () => {
      const remotePath = `${this.cloudFolder}/${path}`;
      const transfer = { token, onProgress: options.onProgress, ready: options.pause?.ready };
      if (this.provider.downloadFile) {
        await cancellable(this.provider.downloadFile(remotePath, tmpPath, transfer), token);
        const got = await computeFileHash(tmpPath);
        if (got !== file.hash) throw mismatch(got);
        return;
      }
      const data = new Uint8Array(await this.provider.download(remotePath, transfer));
      const got = await computeHash(data);
      if (got !== file.hash) throw mismatch(got);
      token.throwIfCancelled();
      await IOUtils.write(tmpPath, data);
    }, token, (attempt, err) =>
      transferMonitor.record("info", `${name}: retry ${attempt} after: ${errorMessage(err)}`), options.pause);

    try {
      for (let i = 0; ; i++) {
        try {
          await fetchFrom(paths[i]);
          break;
        } catch (err) {
          if (i + 1 >= paths.length || !isNotFoundError(err)) throw err;
        }
      }
      token.throwIfCancelled();
      await options.beforeWriting?.();
      await IOUtils.move(tmpPath, targetPath, { noOverwrite: !options.mayReplace });
    } finally {
      await IOUtils.remove(tmpPath, { ignoreAbsent: true }).catch(() => {});
    }
  }

  private async missingCompanions(item: any, entry: ManifestEntry): Promise<CompanionFile[]> {
    const lists = entry.companions || {};
    if (!lists[item.key] && item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_IMPORTED_URL) return [];
    const missing: CompanionFile[] = [];
    for (const companion of lists[item.key] || Object.values(lists)[0] || []) {
      const parts = safeRelative(companion.name).split("/").map(part => localFileName(part, !!Zotero.isWin));
      if (parts[0].startsWith(".")) continue;
      const path = PathUtils.join(this.getStorageDir(item.key), ...parts);
      if (!await IOUtils.exists(path)) missing.push({ ...companion, name: parts.join("/") });
    }
    return missing;
  }

  /** Room and permission to write, checked before anything is transferred. */
  private async checkFolder(directory: string, bytes: number): Promise<void> {
    try {
      await IOUtils.makeDirectory(directory, { ignoreExisting: true });
    } catch (err) {
      throw new LocalDiskError(`Cannot write to ${directory}: ${errorMessage(err)}`);
    }
    let folder: any;
    try {
      folder = Zotero.File?.pathToFile?.(directory);
      // What a transfer interrupted by a crash left behind.
      for (const path of await IOUtils.getChildren(directory)) {
        if (/^\.zc-[0-9a-f]{8}\.part$/.test(PathUtils.filename(path))) await IOUtils.remove(path);
      }
    } catch { /* checked by writing */ }
    if (!folder) return;
    if (!folder.isWritable()) throw new LocalDiskError(`No permission to write to ${directory}`);
    let free = Infinity;
    try { free = folder.diskSpaceAvailable; } catch { /* not known on this system */ }
    if (free < bytes + DISK_RESERVE_BYTES) {
      throw new LocalDiskError(`Not enough free disk space for a file of ${this.formatSize(bytes)}`);
    }
  }

  /** The item was renamed elsewhere: its file is still here under the old name. */
  private async findRenamed(item: any, entry: ManifestEntry, hash: string): Promise<string | null> {
    const directory = this.getStorageDir(item.key);
    const name = item.attachmentFilename;
    try {
      if (!name || !await IOUtils.exists(directory)) return null;
      for (const path of await IOUtils.getChildren(directory)) {
        const stat = await IOUtils.stat(path);
        if (PathUtils.filename(path).startsWith(".") || stat.type === "directory" || stat.size !== entry.size) continue;
        if (await computeFileHash(path) !== hash) continue;
        const target = PathUtils.join(directory, localFileName(name, !!Zotero.isWin));
        if (await IOUtils.exists(target)) return null;
        await IOUtils.move(path, target);
        return target;
      }
    } catch (err) {
      logError(`Could not look for the renamed file of ${item.key}`, err);
    }
    return null;
  }

  /**
   * Download files in the background, a few at a time. Each result is reported
   * through onResult as soon as it is known so the caller can persist it.
   */
  async downloadAll(
    jobs: DownloadJob[],
    onResult: (job: DownloadJob, outcome: DownloadOutcome | TransferFailure) => Promise<void>,
  ): Promise<DownloadSummary> {
    const summary: DownloadSummary = { done: 0, failed: 0, cancelled: false };
    if (jobs.length === 0) return summary;

    let consecutiveFailures = 0;
    this.refusedInARow = 0;
    const token = transferMonitor.token;
    transferMonitor.beginRun("Downloading attachments", jobs.length, true);
    try {
      const manifest = await withRetry(() => this.manifests.read(), token);
      await runPool(jobs, MAX_PARALLEL_TRANSFERS, async (job, place) => {
        if (token.cancelled) {
          summary.cancelled = true;
          return false;
        }
        const key = AttachmentSync.downloadKey(this.connection, job.item.libraryID, job.item.key);
        try {
          const outcome = await this.downloadAttachment(job, manifest, token, place);
          consecutiveFailures = 0;
          summary.done++;
          transferMonitor.clearFailure(key);
          await onResult(job, outcome);
          return true;
        } catch (err) {
          if (err instanceof TransferCancelledError) {
            summary.cancelled = true;
            return false;
          }
          const failure = failureOf(err);
          summary.failed++;
          if (failure.retryAfterMs) transferSlots.throttle(this.connection, failure.retryAfterMs);
          if (failure.kind !== "auth") await onResult(job, failure);
          if (err instanceof CancelledFileError) return true;
          if (failure.kind === "auth" || failure.kind === "blocked" || failure.retryAfterMs > MAX_WAIT_IN_RUN_MS ||
              ++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            summary.stoppedBy = failure.error;
          }
          return !summary.stoppedBy;
        }
      });
    } catch (err) {
      if (!(err instanceof TransferCancelledError)) throw err;
      summary.cancelled = true;
    } finally {
      transferMonitor.endRun();
    }
    return summary;
  }

  // --- Conflicts ---

  /** Of two versions of an item's file, `winner` is the one to use from now on. */
  async declareCurrent(itemKey: string, winner: string, other: string): Promise<void> {
    await this.manifests.update(({ files }) => {
      if (!files[winner] || olderVersions(files, winner, itemKey).includes(other)) return false;
      recordReplacement(files, winner, other, itemKey);
      return true;
    });
  }

  /** Keep the cloud version next to the local one, as a new attachment of the same parent. */
  async addAsSeparateItem(item: any, hash: string): Promise<void> {
    const entry = (await this.manifests.read()).files[hash];
    if (!entry) throw new Error("The other version is no longer in the cloud");
    const name = withSuffix(localFileName(entry.originalName, !!Zotero.isWin), hash.slice(0, 8));
    const directory = PathUtils.join(PathUtils.tempDir, `zotcloud-${generateUUID().slice(0, 8)}`);
    await IOUtils.makeDirectory(directory, { ignoreExisting: true });
    try {
      const path = PathUtils.join(directory, name);
      await this.fetchVerified([entryPath(hash, entry)], { hash, size: entry.size }, path, transferMonitor.token, name);
      await Zotero.Attachments.importFromFile({
        file: path,
        libraryID: item.libraryID,
        ...(item.parentItemID ? { parentItemID: item.parentItemID } : {}),
        title: `${item.getField?.("title") || name} (${hash.slice(0, 8)})`,
      });
    } finally {
      await IOUtils.remove(directory, { recursive: true, ignoreAbsent: true }).catch(() => {});
    }
  }

  // --- Items erased from the library ---

  /**
   * The items are gone from the library. Their files stay in the cloud, marked
   * as removed, until the user removes them with an explicit cleanup.
   */
  async markRemoved(itemKeys: string[]): Promise<number> {
    if (!itemKeys.length) return 0;
    const gone = new Set(itemKeys);
    let marked = 0;
    const at = new Date().toISOString();
    await this.manifests.update(({ files }) => {
      let changed = false;
      marked = 0;
      for (const entry of Object.values(files)) {
        const owners = ownersOf(entry);
        const left = owners.filter(key => !gone.has(key));
        if (entry.removedAt || left.length === owners.length) continue;
        changed = true;
        if (left.length) {
          entry.itemKeys = left;
          if (gone.has(entry.itemKey!)) entry.itemKey = left[0];
        } else {
          entry.removedAt = at;
          entry.removedBy = this.stateManager.deviceId;
          marked++;
        }
      }
      return changed;
    });
    return marked;
  }

  /** @deprecated The cloud file is kept; see markRemoved(). */
  async deleteAttachmentByItemKey(itemKey: string): Promise<number> {
    return this.markRemoved([itemKey]);
  }

  // --- Move / Reorganize ---

  /** Remember that an item's file should be elsewhere under the current settings. */
  /** False if the item cannot be read, so its path is not known. */
  private planMove(item: any, hash: string, files: AttachmentManifest["files"], moves: Map<string, string>): boolean {
    if (this.provider.encrypted) return true; // names say nothing there
    const entry = files[hash];
    let wanted: string;
    try { wanted = this.resolveCloudPath(item); } catch { return false; }
    // Also without the suffix that keeps two files apart, as 0.1.11 names them.
    // A name written under the former rules (0.1.11 left "J. Clin. Oncol." with its
    // last dot) still works and stays; today's rules are for new files.
    const present = withoutSuffix(entryPath(hash, entry), hash).split("/").map(sanitize).join("/");
    if (present !== wanted) moves.set(hash, wanted);
    return true;
  }

  /**
   * Move files in the cloud: copy, list the copy, and only then remove the
   * former file. At any moment the file is where the list says; a list written
   * back by an old version is corrected by repairPath().
   */
  private async moveFiles(moves: Map<string, string>): Promise<{ moved: number; failed: number }> {
    const directories = new CloudDirectories(this.provider, this.cloudFolder);
    const { files } = await this.manifests.read();
    const targets = new Map<string, string>();
    const reserved = new Set<string>();
    for (const [hash, wanted] of moves) {
      if (!files[hash]) continue;
      for (const path of namesFor(wanted, hash)) {
        if (path === entryPath(hash, files[hash])) break;
        if (reserved.has(samePathKey(path)) || isTaken(files, path, hash)) continue;
        // An interrupted copy of this same file may be there already.
        if (files[hash].movingTo !== path && await directories.find(path)) continue;
        reserved.add(samePathKey(path));
        targets.set(hash, path);
        break;
      }
    }
    if (!targets.size) return { moved: 0, failed: 0 };

    await this.manifests.update((manifest) => {
      for (const [hash, to] of targets) {
        const entry = manifest.files[hash];
        if (!entry) continue;
        if (entry.movingTo !== to) endMove(entry);
        entry.movingTo = to;
        entry.movingBy = this.stateManager.deviceId;
      }
      return true;
    });
    const moved = new Map<string, string>();
    let failed = 0;
    let full = false;
    for (const [hash, to] of targets) {
      if (full) { failed++; continue; }
      try {
        await this.copyFile(files[hash], hash, to);
        moved.set(hash, to);
        log(`Reorganized: ${entryPath(hash, files[hash])} → ${to}`);
      } catch (err) {
        if (err instanceof TransferCancelledError) throw err;
        failed++;
        full = classifyFailure(err) === "blocked"; // no room: the others would fail too
        logError(`Failed to move attachment to ${to}`, err);
      }
    }
    const listed = await this.manifests.update((manifest) => {
      for (const [hash, to] of targets) {
        const entry = manifest.files[hash];
        if (!entry) continue;
        if (moved.has(hash) && !isMarked(entry)) setPath(hash, entry, to);
        else if (moved.has(hash)) endMove(entry);
        // A failed one keeps movingTo: part of the file may be there, and
        // finishMoves() continues at the same path.
      }
      return true;
    });

    const removed = new Map<string, string>();
    for (const [hash, to] of moved) {
      const from = entryPath(hash, files[hash]);
      if (!listed.files[hash] || entryPath(hash, listed.files[hash]) !== to) continue;
      try {
        // As the list is now, not as this device wrote it.
        const { manifest } = await this.manifests.readRaw();
        const entry = manifest.files[hash];
        if (!entry || entryPath(hash, entry) !== to || isTaken(manifest.files, from, hash)) continue;
        await this.provider.delete(`${this.cloudFolder}/${from}`);
        removed.set(hash, from);
      } catch (err) {
        if (err instanceof TransferCancelledError) throw err;
        logError(`The former copy of a moved file is still at ${from}`, err); // listed in oldPaths
      }
    }
    if (removed.size) {
      await this.manifests.update((manifest) => {
        let changed = false;
        for (const [hash, from] of removed) changed = dropOldPath(manifest.files[hash], from) || changed;
        return changed;
      });
    }
    return { moved: moved.size, failed };
  }

  /** Try again what moveFiles() of this device could not finish, at most once an hour. */
  async finishMoves(files: AttachmentManifest["files"]): Promise<void> {
    const open = Object.entries(files).filter(([, entry]) =>
      entry.movingTo && entry.movingBy === this.stateManager.deviceId && !isMarked(entry));
    if (!open.length || Date.now() < this.nextMoves) return;
    this.nextMoves = Date.now() + RETRY_MOVES_MS;
    const moves = new Map<string, string>();
    for (const [hash, entry] of open) {
      const item = ownersOf(entry)
        .map(key => Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key))
        .find(found => found && found.isAttachment());
      if (item) this.planMove(item, hash, files, moves);
    }
    const settled = open.map(([hash]) => hash).filter(hash => !moves.has(hash));
    if (settled.length) { // it is where the present settings want it
      await this.manifests.update((manifest) => {
        const entries = settled.map(hash => manifest.files[hash]).filter(entry => entry?.movingTo);
        entries.forEach(entry => endMove(entry));
        return entries.length > 0;
      });
    }
    if (moves.size) await this.moveFiles(moves);
  }

  private async copyFile(entry: ManifestEntry, hash: string, to: string): Promise<void> {
    const fromPath = `${this.cloudFolder}/${entryPath(hash, entry)}`;
    const toPath = `${this.cloudFolder}/${to}`;
    const arrived = async () => {
      try {
        const { size, sha256 } = await this.provider.getFileInfo(toPath);
        return size === entry.size && size > 0 && (!sha256 || sha256.toLowerCase() === hash);
      } catch (err) {
        if (isNotFoundError(err)) return false;
        throw err;
      }
    };

    // Inside the service if it can, without sending the file again.
    if (this.provider.copy) {
      try {
        if (await this.provider.copy(fromPath, toPath) && await arrived()) return;
      } catch (err) {
        if (err instanceof TransferCancelledError) throw err;
        log(`Copying inside the cloud failed, sending the file again: ${err}`);
      }
      if (await arrived()) return; // copied, although the answer was lost
    }

    const data = await this.provider.download(fromPath);
    if (await computeHash(new Uint8Array(data)) !== hash) throw new Error("The file in the cloud is damaged");
    // This replaces what an interrupted copy left there, but never a copy that another device has finished.
    const now = (await this.manifests.readRaw()).manifest.files[hash];
    if (!now || now.movingTo !== to) throw new Error("Another device is moving this file");
    await this.provider.upload(toPath, data);
    if (await computeHash(new Uint8Array(await this.provider.download(toPath))) !== hash) {
      throw new Error("Incomplete upload");
    }
  }

  /**
   * Reorganize ALL existing attachments on cloud based on current settings.
   * Goes through every entry in the manifest, resolves the new cloud path,
   * and moves files whose path has changed. Throws if any could not be moved.
   * Returns the count of files moved.
   */
  async reorganizeAttachments(): Promise<number> {
    const { files } = await this.manifests.read();
    const moves = new Map<string, string>();
    let unreadable = 0;
    transferMonitor.beginRun("Reorganizing attachments", Object.keys(files).length, false);
    try {
      await loadLibrary(Zotero.Libraries.userLibraryID);
      for (const [hash, entry] of Object.entries(files)) {
        transferMonitor.skipFile();
        if (entry.removedAt) continue;
        const item = ownersOf(entry)
          .map(key => Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key))
          .find(found => found && found.isAttachment());
        if (item && !this.planMove(item, hash, files, moves)) {
          unreadable++;
          logError(`${item.key} cannot be read, its file stays where it is`);
        }
      }
      const result = await this.moveFiles(moves);
      const moved = result.moved, failed = result.failed + unreadable;
      log(`Reorganization complete: ${moved} files moved, ${failed} failed`);
      if (failed > 0) throw new Error(tr("zotcloud-reorganize-failed", { failed, moved }));
      return moved;
    } finally {
      transferMonitor.endRun();
    }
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
    // A file must not be named "Unknown" because its item cannot be read just now.
    const ignore = (err: unknown) => { if (isUnloaded(err)) throw err; };
    try { title = item.getField?.("title") || ""; } catch (err) { ignore(err); }

    let year = "";
    try {
      const date = item.getField?.("date") || "";
      const match = date.match(/\d{4}/);
      if (match) year = match[0];
    } catch (err) { ignore(err); }

    let journal = "";
    try {
      journal = item.getField?.("publicationTitle") || item.getField?.("journalAbbreviation") || "";
    } catch (err) { ignore(err); }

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
