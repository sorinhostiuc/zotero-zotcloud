import { AuthToken, FileMetadata, QuotaInfo } from "../core/types";
import { STALL_TIMEOUT_MS, TransferOptions } from "../utils/transfer";
import { ConflictError, NotFoundError } from "../utils/errors";
import { computeHash } from "../crypto/hashing";
import { TransferCancelledError } from "../core/transfer-monitor";

/** After the last byte is sent the server may still be storing a large file. */
const SERVER_STORE_TIMEOUT_MS = 5 * 60000;

/**
 * An upload with progress and a real abort, neither of which fetch() offers
 * here. It gives up only when nothing moves, and the request is aborted before
 * the caller sees the error, so a retry never overlaps it.
 */
export function uploadRequest(
  url: string,
  init: { method: string; headers: Record<string, string>; body: Uint8Array | string },
  { token, onProgress }: TransferOptions = {},
): Promise<Response> {
  let unregister = () => {};
  return new Promise<Response>((resolve, reject) => {
    token?.throwIfCancelled();
    const xhr = new XMLHttpRequest();
    let timer: ReturnType<typeof setTimeout>;
    const fail = (reason: string) => {
      clearTimeout(timer);
      reject(new Error(`Upload failed: ${reason}`));
    };
    const arm = (ms = STALL_TIMEOUT_MS) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // Rejection is delivered later, so the request is closed by then.
        fail(`stalled, no progress for ${ms / 1000}s`);
        xhr.abort();
      }, ms);
    };

    xhr.open(init.method, url, true);
    (xhr as any).mozBackgroundRequest = true; // never a password prompt
    for (const [name, value] of Object.entries(init.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      arm();
      if (event) onProgress?.(event.loaded, event.lengthComputable ? event.total : 0);
    };
    xhr.upload.onload = () => arm(SERVER_STORE_TIMEOUT_MS);
    xhr.onprogress = () => arm();
    xhr.onerror = () => fail("Network error");
    xhr.onabort = () => fail("aborted");
    xhr.onload = () => {
      clearTimeout(timer);
      // The parts of a fetch() Response that the providers use.
      const text = xhr.responseText;
      const response = {
        status: xhr.status,
        ok: xhr.status >= 200 && xhr.status < 300,
        headers: { get: (name: string) => xhr.getResponseHeader(name) },
        text: async () => text,
        json: async () => JSON.parse(text),
        clone: () => response,
      };
      resolve(response as unknown as Response);
    };
    arm();
    xhr.send(init.body as XMLHttpRequestBodyInit);
    unregister = token?.onCancel(() => {
      clearTimeout(timer);
      reject(new TransferCancelledError());
      xhr.abort();
    }) || unregister;
  }).finally(() => unregister());
}

/** Remembers the Date header of the last answer; see CloudProvider.serverTime(). */
export class ServerClock {
  private last: number | null = null;

  note(date: string | null | undefined): void {
    const time = date ? Date.parse(date) : NaN;
    if (!Number.isNaN(time)) this.last = time;
  }

  async ask(request: () => Promise<unknown>): Promise<number | null> {
    this.last = null;
    try {
      await request();
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err; // "not there" is an answer too
    }
    return this.last;
  }
}

/** Options for a piece of a larger upload, so that progress counts the whole. */
export function pieceOptions(options: TransferOptions, offset: number, total: number): TransferOptions {
  return { token: options.token, onProgress: loaded => options.onProgress?.(offset + loaded, total) };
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
  /** Names on the server say nothing: patterns for folders and file names are pointless there. */
  readonly encrypted?: boolean;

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

  /** Copy a file inside the service. Optional. Does not replace a file that is there. */
  copy?(fromPath: string, toPath: string): Promise<boolean>;

  // --- Metadata ---

  /** Get metadata for a specific file */
  getFileInfo(remotePath: string): Promise<FileMetadata>;

  /**
   * The clock of the service now, from the Date header of a fresh answer about
   * `path`, or null if it does not say.
   */
  serverTime?(path: string): Promise<number | null>;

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
