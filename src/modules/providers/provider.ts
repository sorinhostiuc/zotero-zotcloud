import { AuthToken, FileMetadata, QuotaInfo } from "../core/types";
import { STALL_TIMEOUT_MS, TransferOptions } from "../utils/transfer";
import { ConflictError, NotFoundError } from "../utils/errors";
import { computeHash } from "../crypto/hashing";

/**
 * fetch() reports no upload progress and uploads had no limit at all: give up
 * only when the speed would be below 16 KB/s.
 */
export function uploadDeadline<T>(request: Promise<T>, bytes: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Upload timed out: no answer from the server")),
      STALL_TIMEOUT_MS + bytes / 16,
    );
    request.then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

export interface VersionedData {
  data: ArrayBuffer;
  version: string | null;
}

export function toBytes(data: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  return ArrayBuffer.isView(data) ? data : new Uint8Array(data);
}

/** Version of a file on a service that does not provide one. */
export async function contentVersion(data: ArrayBuffer | Uint8Array | string): Promise<string> {
  return "sha256:" + await computeHash(toBytes(data));
}

export async function readIfPresent(
  read: () => Promise<VersionedData>,
): Promise<VersionedData | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof NotFoundError) return null;
    throw err;
  }
}

/** Throw ConflictError unless the file, read now, is still what the writer saw. */
export async function checkUnchanged(
  path: string,
  expected: string | null,
  current: VersionedData | null,
): Promise<void> {
  const same = expected === null
    ? current === null
    : current !== null &&
      (current.version === expected || await contentVersion(current.data) === expected);
  if (!same) throw new ConflictError(path);
}

export interface AuthOptions {
  /**
   * Only an explicit user action (Connect in Settings) may set this. Without
   * it a provider must throw AuthRequiredError instead of opening a browser.
   */
  interactive?: boolean;
}

/**
 * CloudProvider is the abstract interface that all cloud storage providers implement.
 * The SyncEngine interacts ONLY through this interface — never directly with provider APIs.
 *
 * Each provider (Google Drive, Dropbox, pCloud, WebDAV) implements this
 * interface, handling authentication, file operations, and provider-specific quirks
 * behind a uniform API.
 */
export interface CloudProvider {
  // --- Lifecycle ---

  /** Authenticate with the cloud provider (OAuth flow or credentials) */
  authenticate(options?: AuthOptions): Promise<AuthToken>;

  /** Refresh an expired access token */
  refreshToken(): Promise<AuthToken>;

  /** Disconnect and revoke tokens */
  disconnect(): Promise<void>;

  /** Check if currently authenticated */
  isAuthenticated(): boolean;

  // --- File Operations ---

  /** Upload a file or string data to a remote path */
  upload(remotePath: string, data: ArrayBuffer | string, options?: TransferOptions): Promise<FileMetadata>;

  /**
   * Upload from / download to a local file without holding it in memory.
   * Optional: callers fall back to upload() and download(). A wrapper that
   * changes the bytes (encryption) must not pass these through.
   */
  uploadFile?(remotePath: string, localPath: string, options?: TransferOptions): Promise<void>;
  downloadFile?(remotePath: string, localPath: string, options?: TransferOptions): Promise<void>;

  /** Download a file from a remote path */
  download(remotePath: string, options?: TransferOptions): Promise<ArrayBuffer>;

  /**
   * True when writeVersioned() is checked by the service itself. Otherwise the
   * file is read again and compared just before the write.
   */
  readonly atomicVersions: boolean;

  /** Read a file with a token for writeVersioned(). Throws NotFoundError. */
  readVersioned(path: string): Promise<VersionedData>;

  /**
   * Write only if the file still has version `expected`; `null` means it must
   * not exist. Throws ConflictError otherwise. Returns the new version, or
   * null if it is not known: read again before the next write.
   */
  writeVersioned(path: string, data: ArrayBuffer | string, expected: string | null): Promise<string | null>;

  /** Delete a file or folder. Throws unless deleted or definitely absent. */
  delete(remotePath: string): Promise<void>;

  /** List a remote directory completely, or throw (NotFoundError if absent). */
  list(remotePath: string): Promise<FileMetadata[]>;

  /** Create a remote directory (and parent directories if needed) */
  mkdir(remotePath: string): Promise<void>;

  /** Move/rename a file or directory. Optional — returns false if unsupported. */
  move?(fromPath: string, toPath: string): Promise<boolean>;

  // --- Metadata ---

  /** Get metadata for a specific file */
  getFileInfo(remotePath: string): Promise<FileMetadata>;

  /** Check if a file or directory exists */
  exists(remotePath: string): Promise<boolean>;

  // --- Provider Info ---

  /** Get storage quota usage */
  getQuota(): Promise<QuotaInfo>;

  /** Get provider display name (e.g., "Google Drive") */
  getName(): string;

  /** Get provider icon path for UI */
  getIcon(): string;
}
