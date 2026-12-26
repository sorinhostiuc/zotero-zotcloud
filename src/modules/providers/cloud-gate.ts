/**
 * The only way to a cloud folder, for the sync engine, the Cloud Browser and
 * the settings. SyncEngine.addProvider() puts every provider behind a gate, and
 * nothing hands the provider out again (tests/unit/cloud-gate-static.test.ts).
 *
 * Encrypted folder: content and names are encrypted on the way out and checked
 * on the way in. Any other folder: passed on unchanged, unless it turns out to
 * be encrypted, or the user still believes that it is.
 */
import type { AuthToken, FileMetadata, QuotaInfo } from "../core/types";
import { transferMonitor, TransferCancelledError } from "../core/transfer-monitor";
import { EncryptedDataError, EncryptionError, PassphraseError, RollbackError } from "../crypto/errors";
import {
  awaitsDecision, checkHeader, decidedFor, FolderRecord, folderRecord, forgetFolder, isOwnFile, plainName, SeenVersions,
  unlockFolder,
} from "../crypto/folder";
import {
  contentSize, FolderKeys, HEADER_NAME, openBytes, openName, openObject, sealBytes, sealName, sealObject, storedSize,
} from "../crypto/format";
import { say } from "../crypto/messages";
import { ConflictError, NotFoundError } from "../utils/errors";
import { cleanRemotePath } from "../utils/remote-path";
import { isNotFoundError, TransferOptions } from "../utils/transfer";
import { generateUUID } from "../utils/uuid";
import { AuthOptions, CloudProvider, contentVersion, readIfPresent, toBytes, VersionedData } from "./provider";

type FileTransfer = (remotePath: string, localPath: string, options?: TransferOptions) => Promise<void>;

/** The provider contract with the optional parts some providers have. */
export type WireProvider = CloudProvider & {
  upload(remotePath: string, data: ArrayBuffer | string, options?: TransferOptions): Promise<FileMetadata>;
  copy?(fromPath: string, toPath: string): Promise<boolean>;
  move?(fromPath: string, toPath: string): Promise<boolean>;
  serverTime?(path: string): Promise<number | null>;
  uploadFile?: FileTransfer;
  downloadFile?: FileTransfer;
};

/** How long the header of a folder is trusted to be as it was last seen. */
const HEADER_TTL_MS = 5 * 60000;
const MAX_WRITE_ATTEMPTS = 5;
/** An answer older than one before may be a copy that is brought up to date a moment later. */
const STALE_WAIT_MS = 1500;

/** A list that came back older than before. */
export interface OlderVersion { path: string; sequence: number }

/** Lists that every device rewrites in place: an old copy of these must be noticed. */
const isRewritten = (path: string) => /(^|\/)_?manifest\.json$/.test(path);

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export class CloudGate implements CloudProvider {
  readonly #inner: WireProvider;
  /** Only an encrypted folder: this object never changes between encrypting and not. */
  readonly #record: Extract<FolderRecord, { state: "encrypted" }> | null;
  /** Without a trailing slash; "" is the root. */
  readonly #folder: string;
  /** The same as the engine writes it: an encrypted folder is stored without spaces around its name. */
  readonly #given: string;
  #keys: Promise<FolderKeys> | null = null;
  #checked: { at: number; done: Promise<void> } | null = null;
  #seen: SeenVersions | null = null;
  #names = new Map<string, string>();
  #foreign = new Map<string, number>();
  #sealed = false;
  /** Lists that are older in the cloud than they were, by path. */
  #older = new Map<string, number>();
  /** Lists that could not be opened when last read, by path. */
  #damaged = new Set<string>();

  /** Streaming from and to the disk, when that is possible. */
  uploadFile?: FileTransfer;
  downloadFile?: FileTransfer;

  constructor(inner: CloudProvider, readonly key: string, cloudFolder: string) {
    if (inner instanceof CloudGate) throw new Error("This provider is behind a gate already");
    this.#inner = inner as WireProvider;
    this.#given = cleanRemotePath(cloudFolder).replace(/^\/$/, "");
    const record = folderRecord(key);
    this.#record = record?.state === "encrypted" && decidedFor(record, cloudFolder) ? record : null;
    this.#folder = this.#record ? plainName(cloudFolder) : this.#given;
    if (this.encrypted) {
      this.uploadFile = (remote, local, options) => this.#uploadFile(remote, local, options);
      this.downloadFile = (remote, local, options) => this.#downloadFile(remote, local, options);
    } else {
      if (this.#inner.uploadFile) {
        this.uploadFile = async (remote, local, options) => {
          await this.#plainWrite(remote);
          return this.#inner.uploadFile!(remote, local, options);
        };
      }
      if (this.#inner.downloadFile) {
        this.downloadFile = async (remote, local, options) => {
          await this.#plain();
          return this.#inner.downloadFile!(remote, local, options);
        };
      }
    }
  }

  /** Names on the server say nothing: patterns for folders and file names are pointless here. */
  get encrypted(): boolean {
    return !!this.#record;
  }

  get atomicVersions(): boolean {
    return this.#inner.atomicVersions;
  }

  // --- Not about data ---

  authenticate(options?: AuthOptions): Promise<AuthToken> { return this.#inner.authenticate(options); }
  refreshToken(): Promise<AuthToken> { return this.#inner.refreshToken(); }
  isAuthenticated(): boolean { return this.#inner.isAuthenticated(); }
  getQuota(): Promise<QuotaInfo> { return this.#inner.getQuota(); }
  getName(): string { return this.#inner.getName(); }
  getIcon(): string { return this.#inner.getIcon(); }

  /** Also forgets the passphrase on this computer. */
  async disconnect(): Promise<void> {
    try {
      await this.#inner.disconnect();
    } finally {
      this.#keys = null;
      await forgetFolder(this.key);
      this.#clearForeign();
    }
  }

  /** For sealProvider(): the provider behind the gate must stop as well. */
  sealWith(seal: (provider: unknown) => void): void {
    this.#sealed = true;
    this.#keys = null;
    seal(this.#inner);
  }

  /** What is older in the cloud now than this computer has seen it, for the settings. */
  get olderVersions(): OlderVersion[] {
    return Array.from(this.#older, ([path, sequence]) => ({ path, sequence }));
  }

  /** Lists that are damaged in the cloud, as far as this computer has seen, for the settings. */
  get damagedLists(): string[] {
    return [...this.#damaged];
  }

  get rollbackSeen(): string {
    return Array.from(this.#older.keys()).join(", ");
  }

  /** The user accepts these versions, although they are older. Anything older still is refused as before. */
  async acceptCurrentVersions(shown = this.olderVersions): Promise<void> {
    const { seen } = await this.#open();
    for (const { path, sequence } of shown) {
      if (this.#older.get(path) !== sequence) continue; // changed since it was shown
      seen.accept(path, sequence);
      this.#older.delete(path);
    }
  }

  // --- State of the folder ---

  /** Read the header again now and then: folders are deleted, replaced and encrypted. */
  #checkHeader(expected: string | null): Promise<void> {
    if (!this.#checked || Date.now() - this.#checked.at >= HEADER_TTL_MS) {
      const check = { at: Date.now(), done: checkHeader(this.#inner, this.#folder, expected) };
      this.#checked = check;
      check.done.catch(() => { if (this.#checked === check) this.#checked = null; });
    }
    return this.#checked.done;
  }

  /** Before any use of a folder that is not encrypted. */
  async #plain(): Promise<void> {
    this.#mustBeOpen();
    await this.#checkHeader(null);
  }

  /** What is decided about this connection now, not when this object was made. Settings of another folder do not count. */
  #mustBeOpen(): void {
    const record = folderRecord(this.key);
    const here = decidedFor(record, this.#given) && record!.state === (this.#record ? "encrypted" : "plain");
    const undecided = !this.#record && (!record || awaitsDecision(this.key, this.#given));
    if (!here && !undecided) throw new EncryptionError(say("zotcloud-enc-closed"));
  }

  #mustBeDecided(): void {
    if (awaitsDecision(this.key, this.#given)) throw new PassphraseError(say("zotcloud-enc-decide"));
  }

  async #plainWrite(...paths: string[]): Promise<void> {
    if (paths.some(path => cleanRemotePath(path) === `${this.#folder}/${HEADER_NAME}`)) {
      throw new EncryptionError(say("zotcloud-enc-reserved"));
    }
    await this.#plain();
    // Last, right before the request: the user may have decided meanwhile.
    this.#mustBeDecided();
    this.#mustBeOpen();
  }

  /** Before any use of an encrypted folder. */
  async #open(): Promise<{ keys: FolderKeys; seen: SeenVersions }> {
    if (this.#sealed) throw new TransferCancelledError();
    this.#mustBeOpen();
    const record = this.#record!;
    if (!this.#keys) {
      const keys = unlockFolder(this.key, record.header);
      this.#keys = keys;
      keys.catch(() => { if (this.#keys === keys) this.#keys = null; });
    }
    const keys = await this.#keys;
    await this.#checkHeader(record.header);
    this.#seen ||= new SeenVersions(keys.folderId, this.key);
    return { keys, seen: this.#seen };
  }

  /** Path inside the folder, "" for the folder itself. */
  #relative(path: string): string {
    let clean = cleanRemotePath(path);
    if (clean === this.#given || clean.startsWith(`${this.#given}/`)) clean = this.#folder + clean.slice(this.#given.length);
    if (clean === this.#folder) return "";
    if (!clean.startsWith(`${this.#folder}/`)) throw new EncryptionError(say("zotcloud-enc-outside", { path }));
    return clean.slice(this.#folder.length + 1);
  }

  async #stored(keys: FolderKeys, relative: string): Promise<string> {
    let parent = "", stored = this.#folder;
    for (const name of relative.split("/").filter(Boolean)) {
      const path = parent ? `${parent}/${name}` : name;
      let hidden = this.#names.get(path);
      if (!hidden) {
        hidden = await sealName(keys, parent, name);
        if (this.#names.size > 20000) this.#names.clear();
        this.#names.set(path, hidden);
      }
      stored += `/${hidden}`;
      parent = path;
    }
    return stored;
  }

  /** Run a request; its errors then name the path that the caller knows. */
  async #as<T>(path: string, request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (err) {
      if (isNotFoundError(err)) throw new NotFoundError(path);
      if (err instanceof ConflictError) throw new ConflictError(path);
      throw err;
    }
  }

  /** A damaged object is reported with its name on the server too. */
  async #named<T>(stored: string, opening: Promise<T>): Promise<T> {
    try {
      return await opening;
    } catch (err) {
      if (err instanceof EncryptedDataError) throw new EncryptedDataError(err.path, stored, isRewritten(err.path));
      throw err;
    }
  }

  /** What the provider says about a stored object, as the caller knows it. No checksums: they are of other bytes. */
  #describe(path: string, info: FileMetadata): FileMetadata {
    const clean = cleanRemotePath(path);
    return {
      name: clean.split("/").pop() || "",
      path: clean,
      size: info.isDirectory ? info.size : contentSize(info.size),
      lastModified: info.lastModified,
      isDirectory: info.isDirectory,
      ...(info.etag ? { etag: info.etag } : {}),
    };
  }

  /** Progress in bytes of the content, although slightly more is sent. */
  #scaled(options: TransferOptions | undefined): TransferOptions | undefined {
    if (!options?.onProgress) return options;
    const { onProgress, token } = options;
    return {
      token,
      onProgress: (loaded, total) => {
        const size = contentSize(total);
        onProgress(total > 0 ? Math.round((loaded / total) * size) : loaded, size);
      },
    };
  }

  // --- Reading ---

  /**
   * Read, decrypt, and refuse a version older than one seen before. One more
   * attempt first: a service may briefly answer with the former one.
   */
  async #read(
    path: string, get: (stored: string) => Promise<VersionedData>, options?: TransferOptions,
  ): Promise<VersionedData & { sequence: number }> {
    const { keys, seen } = await this.#open();
    const relative = this.#relative(path);
    const stored = await this.#stored(keys, relative);
    for (let attempt = 1; ; attempt++) {
      const expected = seen.get(relative); // before asking: this computer may write meanwhile
      const { data, version } = await this.#as(path, get(stored));
      const { content, sequence } = await this.#named(stored, openBytes(keys, relative, new Uint8Array(data), options?.token))
        .catch((err) => {
          if (err instanceof EncryptedDataError && isRewritten(relative)) this.#damaged.add(relative);
          throw err;
        });
      this.#damaged.delete(relative);
      if (sequence >= expected) {
        this.#older.delete(relative);
        if (sequence > 0) seen.raise(relative, sequence);
        return { data: content.buffer as ArrayBuffer, version, sequence };
      }
      if (attempt > 1) {
        this.#older.set(relative, sequence);
        throw new RollbackError(relative);
      }
      await new Promise(resolve => setTimeout(resolve, STALE_WAIT_MS));
      options?.token?.throwIfCancelled();
    }
  }

  async download(remotePath: string, options?: TransferOptions): Promise<ArrayBuffer> {
    if (!this.encrypted) {
      await this.#plain();
      return this.#inner.download(remotePath, options);
    }
    const get = async (stored: string) => {
      await options?.ready?.();
      return { data: await this.#inner.download(stored, this.#scaled(options)), version: null };
    };
    return (await this.#read(remotePath, get, options)).data;
  }

  async readVersioned(path: string): Promise<VersionedData> {
    if (!this.encrypted) {
      await this.#plain();
      return this.#inner.readVersioned(path);
    }
    const { data, version } = await this.#read(path, stored => this.#inner.readVersioned(stored));
    return { data, version };
  }

  async list(remotePath: string): Promise<FileMetadata[]> {
    if (!this.encrypted) {
      await this.#plain();
      return this.#inner.list(remotePath);
    }
    const { keys } = await this.#open();
    const relative = this.#relative(remotePath);
    const entries: FileMetadata[] = [];
    let foreign = 0;
    for (const entry of await this.#as(remotePath, this.#inner.list(await this.#stored(keys, relative)))) {
      const name = await openName(keys, relative, entry.name);
      if (name !== null) entries.push(this.#describe(`${this.#folder}/${relative}/${name}`, entry));
      else if (relative || !isOwnFile(entry.name)) foreign++;
    }
    this.#noteForeign(relative, foreign);
    return entries;
  }

  /** Written there by something that does not encrypt: never used, and the user should know. */
  #noteForeign(folder: string, count: number): void {
    if (count) this.#foreign.set(folder, count); else this.#foreign.delete(folder);
    const total = Array.from(this.#foreign.values()).reduce((a, b) => a + b, 0);
    if (!total) this.#clearForeign();
    else if (count) {
      transferMonitor.notice(`encryption-foreign:${this.key}`, say("zotcloud-enc-foreign", { connection: this.key, count: total }));
    }
  }

  #clearForeign(): void {
    this.#foreign.clear();
    transferMonitor.clearNotice(`encryption-foreign:${this.key}`);
  }

  async getFileInfo(remotePath: string): Promise<FileMetadata> {
    if (!this.encrypted) {
      await this.#plain();
      return this.#inner.getFileInfo(remotePath);
    }
    const { keys } = await this.#open();
    const stored = await this.#stored(keys, this.#relative(remotePath));
    return this.#describe(remotePath, await this.#as(remotePath, this.#inner.getFileInfo(stored)));
  }

  async exists(remotePath: string): Promise<boolean> {
    if (!this.encrypted) {
      await this.#plain();
      return this.#inner.exists(remotePath);
    }
    const { keys } = await this.#open();
    return this.#inner.exists(await this.#stored(keys, this.#relative(remotePath)));
  }

  /** The clock of the service, or null if it does not say. */
  async serverTime(path: string): Promise<number | null> {
    if (!this.encrypted) {
      await this.#plain();
      return await this.#inner.serverTime?.(path) ?? null;
    }
    const { keys } = await this.#open();
    return await this.#inner.serverTime?.(await this.#stored(keys, this.#relative(path))) ?? null;
  }

  // --- Writing ---

  async upload(remotePath: string, data: ArrayBuffer | string, options?: TransferOptions): Promise<FileMetadata> {
    if (!this.encrypted) {
      await this.#plainWrite(remotePath);
      return this.#inner.upload(remotePath, data, options);
    }
    const { keys, seen } = await this.#open();
    const relative = this.#file(remotePath);
    const content = toBytes(data);
    if (isRewritten(relative) || seen.get(relative)) {
      await this.#replace(remotePath, data);
    } else {
      const sealed = await sealBytes(keys, relative, 0, content, options?.token);
      const stored = await this.#stored(keys, relative);
      await options?.ready?.();
      await this.#inner.upload(stored, sealed.buffer as ArrayBuffer, this.#scaled(options));
    }
    return this.#describe(remotePath, {
      name: "", path: "", size: storedSize(content.length), lastModified: new Date().toISOString(), isDirectory: false,
    });
  }

  /** Unconditional, but never with a lower sequence number than what is there. */
  async #replace(path: string, data: ArrayBuffer | string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const current = await readIfPresent(() => this.readVersioned(path));
      try {
        await this.writeVersioned(path, data, current && current.version);
        return;
      } catch (err) {
        if (!(err instanceof ConflictError) || attempt >= MAX_WRITE_ATTEMPTS) throw err;
      }
    }
  }

  #file(path: string): string {
    const relative = this.#relative(path);
    if (!relative) throw new EncryptionError(say("zotcloud-enc-reserved"));
    return relative;
  }

  async writeVersioned(path: string, data: ArrayBuffer | string, expected: string | null): Promise<string | null> {
    if (!this.encrypted) {
      await this.#plainWrite(path);
      return this.#inner.writeVersioned(path, data, expected);
    }
    return this.#write(path, data, expected, true);
  }

  async #write(path: string, data: ArrayBuffer | string, expected: string | null, numbered: boolean): Promise<string | null> {
    const { keys, seen } = await this.#open();
    const relative = this.#file(path);
    // The time as a floor: a file deleted and made again elsewhere still counts up.
    const sequence = numbered ? Math.max(seen.get(relative) + 1, Date.now()) : 0;
    const sealed = await sealBytes(keys, relative, sequence, toBytes(data));
    const stored = await this.#stored(keys, relative);
    const version = await this.#as(path, this.#inner.writeVersioned(stored, sealed.buffer as ArrayBuffer, expected));
    if (numbered) seen.raise(relative, sequence);
    this.#older.delete(relative);
    this.#damaged.delete(relative);
    return version;
  }

  async mkdir(remotePath: string): Promise<void> {
    if (!this.encrypted) {
      await this.#plainWrite(remotePath);
      return this.#inner.mkdir(remotePath);
    }
    const { keys } = await this.#open();
    return this.#inner.mkdir(await this.#stored(keys, this.#relative(remotePath)));
  }

  async delete(remotePath: string): Promise<void> {
    if (!this.encrypted) {
      await this.#plainWrite(remotePath);
      return this.#inner.delete(remotePath);
    }
    const { keys } = await this.#open();
    // The folder itself holds the header, without which nothing in it can be read.
    return this.#inner.delete(await this.#stored(keys, this.#file(remotePath)));
  }

  /**
   * Before a damaged list is replaced, because the user asked for it: keep what
   * is there under another name, and check the copy. Returns the version to
   * replace and the name of the copy; null if the list can be read after all.
   * `wait`: a file that is still being written looks like a damaged one.
   */
  async setAside(path: string, wait: number): Promise<{ version: string | null; copy: string } | null> {
    if (!this.encrypted) throw new EncryptionError(say("zotcloud-enc-closed"));
    const { keys } = await this.#open();
    const relative = this.#file(path);
    const stored = await this.#stored(keys, relative);
    const first = new Uint8Array((await this.#as(path, this.#inner.readVersioned(stored))).data);
    await new Promise(resolve => setTimeout(resolve, wait));
    const { data, version } = await this.#as(path, this.#inner.readVersioned(stored));
    const found = new Uint8Array(data);
    try {
      await openBytes(keys, relative, found);
      return null;
    } catch (err) {
      if (!(err instanceof EncryptedDataError)) throw err;
    }
    if (!sameBytes(first, found)) throw new ConflictError(path);
    // Encrypted once more, so whatever it is, it does not arrive there as it is.
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", found as BufferSource));
    const name = Array.from(digest.subarray(0, 4), b => b.toString(16).padStart(2, "0")).join("");
    const copy = path.replace(/\.json$/, `.damaged-${name}.json`);
    await this.upload(copy, found.slice().buffer as ArrayBuffer);
    if (!sameBytes(new Uint8Array(await this.download(copy)), found)) throw new EncryptedDataError(this.#file(copy));
    return { version, copy: this.#file(copy) };
  }

  /** Does not replace a file that is there. */
  async copy(fromPath: string, toPath: string): Promise<boolean> {
    if (!this.encrypted) {
      await this.#plainWrite(fromPath, toPath);
      return this.#inner.copy ? this.#inner.copy(fromPath, toPath) : false;
    }
    const target = this.#file(toPath);
    const data = await this.#source(fromPath);
    if (!data) return false;
    // An object belongs to its place, so the server cannot copy it for us.
    await this.#write(toPath, data, null, isRewritten(target));
    return true;
  }

  async move(fromPath: string, toPath: string): Promise<boolean> {
    if (!this.encrypted) {
      await this.#plainWrite(fromPath, toPath);
      return this.#inner.move ? this.#inner.move(fromPath, toPath) : false;
    }
    if (this.#file(fromPath) === this.#file(toPath)) return true;
    const data = await this.#source(fromPath);
    if (!data) return false;
    await this.upload(toPath, data);
    await this.delete(fromPath);
    return true;
  }

  async #source(path: string): Promise<ArrayBuffer | null> {
    try {
      return await this.download(path);
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  // --- Large files, one chunk in memory ---

  async #uploadFile(remotePath: string, localPath: string, options?: TransferOptions): Promise<void> {
    const { keys } = await this.#open();
    const relative = this.#file(remotePath);
    const stored = await this.#stored(keys, relative);
    const size = (await IOUtils.stat(localPath)).size ?? 0;
    const read = (offset: number, maxBytes: number) =>
      maxBytes ? IOUtils.read(localPath, { offset, maxBytes }) : new Uint8Array(0);
    if (!this.#inner.uploadFile) {
      const sealed = new Uint8Array(storedSize(size));
      let at = 0;
      await sealObject(keys, relative, 0, size, read, (bytes) => { sealed.set(bytes, at); at += bytes.length; }, options?.token);
      await options?.ready?.();
      await this.#inner.upload(stored, sealed.buffer as ArrayBuffer, this.#scaled(options));
      return;
    }
    await this.#withTemporary(async (temporary) => {
      await sealObject(keys, relative, 0, size, read, appendTo(temporary), options?.token);
      await options?.ready?.();
      await this.#inner.uploadFile!(stored, temporary, this.#scaled(options));
    });
  }

  /** Nothing usable is left at `localPath` if this throws. */
  async #downloadFile(remotePath: string, localPath: string, options?: TransferOptions): Promise<void> {
    const { keys, seen } = await this.#open();
    const relative = this.#file(remotePath);
    // Such files are small, and an old version of them must be noticed.
    if (isRewritten(relative) || seen.get(relative) || !this.#inner.downloadFile) {
      await IOUtils.write(localPath, new Uint8Array(await this.download(remotePath, options)));
      return;
    }
    const stored = await this.#stored(keys, relative);
    await this.#withTemporary(async (temporary) => {
      await options?.ready?.();
      await this.#inner.downloadFile!(stored, temporary, this.#scaled(options));
      const size = (await IOUtils.stat(temporary)).size ?? 0;
      try {
        await this.#named(stored, openObject(keys, relative, size,
          (offset, maxBytes) => IOUtils.read(temporary, { offset, maxBytes }), appendTo(localPath), options?.token));
      } catch (err) {
        await IOUtils.remove(localPath, { ignoreAbsent: true });
        throw err;
      }
    });
  }

  /** Holds only encrypted bytes. */
  async #withTemporary(use: (path: string) => Promise<void>): Promise<void> {
    const path = PathUtils.join(PathUtils.tempDir, `zotcloud-${generateUUID()}.enc`);
    try {
      await use(path);
    } finally {
      await IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

function appendTo(path: string): (bytes: Uint8Array) => Promise<void> {
  let mode: "overwrite" | "append" = "overwrite";
  return async (bytes) => {
    await IOUtils.write(path, bytes, { mode });
    mode = "append";
  };
}

/** Put a provider behind the gate of its connection. */
export function gated(provider: CloudProvider, key: string, cloudFolder: string): CloudGate {
  return new CloudGate(provider, key, cloudFolder);
}
