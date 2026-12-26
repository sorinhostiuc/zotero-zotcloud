import {
  AuthOptions, checkUnchanged, CloudProvider, contentVersion, pieceOptions, readIfPresent, toBytes, uploadRequest,
  VersionedData,
} from "./provider";
import { AuthToken, FileMetadata, QuotaInfo } from "../core/types";
import {
  OAuthConfig,
  startOAuthFlow,
  refreshAccessToken,
  storeTokens,
  loadTokens,
  removeTokens,
  tokenEpoch,
} from "./oauth-helper";
import { getSecret, removeSecret, SECRETS, setSecret } from "../core/credentials";
import { log, logError } from "../utils/logger";
import { AuthRequiredError, guard, readBody, TransferOptions } from "../utils/transfer";
import {
  ConflictError, httpError, NotFoundError, parseRetryAfter, PermanentError, QuotaError, RateLimitError,
} from "../utils/errors";
import { cleanRemotePath, deletablePath } from "../utils/remote-path";

/**
 * Google Drive provider.
 * Uses Google Drive API v3 (REST) with OAuth 2.0.
 *
 * File layout: Uses a dedicated "ZotCloud" folder in user's Drive root.
 * Drive allows several folders with one name (two devices creating it at once):
 * all of them are read, writes go to the oldest, nothing is merged or removed.
 * Upload: one request up to 5 MB, resumable (in chunks) above that.
 * Delete: moves to the Drive trash, where the user can still restore it.
 * Rate limits: 12,000 requests/day, 1,000 requests/100s/user.
 */

const API_BASE = "https://www.googleapis.com/drive/v3";
const UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_TYPE = "application/vnd.google-apps.folder";

/** Inside '...' of a search query, backslash and quote are escaped. */
function escapeQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export class GoogleDriveProvider implements CloudProvider {
  private token: AuthToken | null = null;
  // folder path → ids of every folder with that path, oldest first; files are never cached
  private folderCache = new Map<string, string[]>();
  private creatingFolders = new Map<string, Promise<string[]>>();
  private simpleLimit = 5 * 1024 * 1024;
  private chunkSize = 8 * 1024 * 1024; // resumable chunks: multiples of 256 KB
  readonly atomicVersions = false; // v3 has no conditional writes

  private readonly oauthConfig: OAuthConfig = {
    providerName: "Google Drive",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientId: "", // User must configure via Google Cloud Console
    scopes: ["https://www.googleapis.com/auth/drive.file"],
    redirectPort: 23120,
    usePKCE: false,
    extraAuthParams: {
      access_type: "offline",
      prompt: "consent",
    },
  };

  /** Set OAuth client credentials (user configures from Google Cloud Console) */
  setCredentials(clientId: string, clientSecret: string) {
    this.oauthConfig.clientId = clientId;
    this.oauthConfig.clientSecret = clientSecret;
    Zotero.Prefs.set("extensions.zotcloud.gdrive.clientId", clientId);
    void setSecret(SECRETS.gdriveClientSecret, clientSecret);
  }

  async authenticate(options: AuthOptions = {}): Promise<AuthToken> {
    // Load credentials from prefs
    this.oauthConfig.clientId =
      (Zotero.Prefs.get("extensions.zotcloud.gdrive.clientId") as string) || "";
    this.oauthConfig.clientSecret = (await getSecret(SECRETS.gdriveClientSecret)) || "";

    if (!this.oauthConfig.clientId) {
      throw new Error(
        "Google Drive client ID not configured. Create a project at console.cloud.google.com, " +
        "enable Drive API, create OAuth credentials, and add your email as a test user.",
      );
    }

    // Try loading existing tokens
    const epoch = tokenEpoch("GoogleDrive");
    const stored = await loadTokens("GoogleDrive");
    if (stored && stored.expiresAt > Date.now() + 60000) {
      this.token = stored;
      log("Google Drive: using stored token");
      return stored;
    }

    // Try refresh
    if (stored?.refreshToken) {
      try {
        this.token = await refreshAccessToken(
          this.oauthConfig,
          stored.refreshToken,
        );
        await this.keepRefreshed(epoch);
        log("Google Drive: refreshed token");
        return this.token;
      } catch (err) {
        // Offline or expired: a background sync must never open the browser.
        if (!options.interactive) throw err;
        log("Google Drive: refresh failed, starting new flow");
      }
    }
    if (!options.interactive) throw new AuthRequiredError("Google Drive");

    // Start new OAuth flow
    this.token = await startOAuthFlow(this.oauthConfig);
    await storeTokens("GoogleDrive", this.token);
    log("Google Drive: authenticated successfully");
    return this.token;
  }

  async refreshToken(): Promise<AuthToken> {
    if (!this.token?.refreshToken) {
      return this.authenticate();
    }
    const epoch = tokenEpoch("GoogleDrive");
    this.token = await refreshAccessToken(
      this.oauthConfig,
      this.token.refreshToken,
    );
    await this.keepRefreshed(epoch);
    return this.token!;
  }

  /** Disconnect may have happened while the refresh was running. */
  private async keepRefreshed(epoch: number): Promise<void> {
    if (await storeTokens("GoogleDrive", this.token!, epoch)) return;
    this.token = null;
    throw new AuthRequiredError("Google Drive");
  }

  async disconnect(): Promise<void> {
    await removeTokens("GoogleDrive");
    await removeSecret(SECRETS.gdriveClientSecret);
    this.token = null;
    this.folderCache.clear();
    log("Google Drive: disconnected");
  }

  isAuthenticated(): boolean {
    return this.token !== null && this.token.expiresAt > Date.now();
  }

  async upload(
    remotePath: string,
    data: ArrayBuffer | string,
    options?: TransferOptions,
  ): Promise<FileMetadata> {
    const path = cleanRemotePath(remotePath);
    return this.toFileMetadata((await this.store(path, toBytes(data), options)).file, path);
  }

  private async store(
    path: string, body: Uint8Array, options: TransferOptions = {},
  ): Promise<{ file: any; created: boolean }> {
    await this.ensureAuth();

    const name = path.split("/").pop() || "";
    const parentId = await this.ensureFolderPath(path.substring(0, path.lastIndexOf("/")) || "/");

    // Check if file already exists
    const existingId: string | undefined = (await this.findChild(name, parentId))?.id;
    const done = (file: any) => ({ file, created: !existingId });
    const metadata = JSON.stringify(existingId ? {} : { name, parents: [parentId] });

    if (body.byteLength > this.simpleLimit) {
      return done(await this.uploadResumable(existingId, metadata, body, options));
    }
    if (existingId) {
      // Update existing file
      const response = await this.apiRequest(
        `${UPLOAD_BASE}/files/${existingId}?uploadType=media`,
        "PATCH",
        body,
        { "Content-Type": "application/octet-stream" },
        (url, init) => uploadRequest(url, init, options),
      );
      return done(await response.json());
    }

    // Create new file (multipart upload)
    const boundary = "zotcloud_boundary_" + Date.now();
    const response = await this.apiRequest(
      `${UPLOAD_BASE}/files?uploadType=multipart`,
      "POST",
      this.buildMultipartBody(boundary, metadata, body),
      { "Content-Type": `multipart/related; boundary=${boundary}` },
      (url, init) => uploadRequest(url, init, options),
    );
    return done(await response.json());
  }

  /** Nothing changes in Drive until the last chunk has arrived. */
  private async uploadResumable(
    existingId: string | undefined,
    metadata: string,
    body: Uint8Array,
    options: TransferOptions,
  ): Promise<any> {
    const total = body.byteLength;
    const start = await this.apiRequest(
      `${UPLOAD_BASE}/files${existingId ? "/" + existingId : ""}?uploadType=resumable`,
      existingId ? "PATCH" : "POST",
      metadata,
      {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(total),
      },
    );
    const session = start.headers.get("Location");
    if (!session || new URL(session).origin !== new URL(UPLOAD_BASE).origin) {
      throw new Error("Google Drive did not open an upload session");
    }

    let offset = 0;
    for (;;) {
      const chunk = body.subarray(offset, offset + this.chunkSize);
      const piece = pieceOptions(options, offset, total);
      const response = await this.apiRequest(
        session,
        "PUT",
        chunk,
        { "Content-Range": `bytes ${offset}-${offset + chunk.byteLength - 1}/${total}` },
        (url, init) => uploadRequest(url, init, piece),
      );
      if (response.status !== 308) return response.json();
      // 308: continue after the last byte Drive says it has.
      const range = /-(\d+)$/.exec(response.headers.get("Range") || "");
      const next = range ? Number(range[1]) + 1 : 0;
      if (next <= offset || next >= total) throw new Error("Google Drive upload made no progress");
      offset = next;
    }
  }

  async download(remotePath: string, options?: TransferOptions): Promise<ArrayBuffer> {
    await this.ensureAuth();

    const fileId = await this.resolveFileId(remotePath);
    if (!fileId) throw new NotFoundError(remotePath);

    const response = await this.apiRequest(
      `${API_BASE}/files/${fileId}?alt=media`,
      "GET",
      undefined,
      undefined,
      (u, i) => guard(fetch(u, i), options?.token),
    );

    return readBody(response, options);
  }

  async readVersioned(remotePath: string): Promise<VersionedData> {
    const data = await this.download(remotePath);
    return { data, version: await contentVersion(data) };
  }

  async writeVersioned(
    remotePath: string,
    data: ArrayBuffer | string,
    expected: string | null,
  ): Promise<string | null> {
    const path = cleanRemotePath(remotePath);
    await checkUnchanged(remotePath, expected, await readIfPresent(() => this.readVersioned(path)));
    const { file, created } = await this.store(path, toBytes(data));
    if (expected === null && created) {
      // Drive allows two files with one name. The oldest is the real one.
      const winner = await this.find(path);
      if (winner && winner.id !== file.id) {
        await this.trash(file.id);
        throw new ConflictError(remotePath);
      }
    }
    return contentVersion(data);
  }

  async delete(remotePath: string): Promise<void> {
    await this.ensureAuth();
    const parts = deletablePath(remotePath).split("/").filter(Boolean);
    const name = parts.pop()!;
    this.folderCache.clear(); // a folder created meanwhile must not be missed

    const matches: any[] = [];
    for (const parentId of await this.folderIds(parts, false)) {
      matches.push(...await this.search(
        `name = '${escapeQuery(name)}' and '${parentId}' in parents and trashed = false`,
        "id,mimeType",
      ));
    }
    // Every file of that name, or the next one would take its place.
    const files = matches.filter(f => f.mimeType !== FOLDER_TYPE);
    if (files.length === 0 && matches.length > 1) {
      // Which one is meant cannot be known, and removing all is not our call.
      throw new PermanentError(
        `Google Drive has ${matches.length} folders named "${remotePath}"; nothing was removed. ` +
        "Move their content into one of them in Google Drive.",
      );
    }
    for (const match of files.length ? files : matches) await this.trash(match.id);
    this.folderCache.clear();
  }

  private async trash(fileId: string): Promise<void> {
    try {
      await this.apiRequest(
        `${API_BASE}/files/${fileId}`,
        "PATCH",
        JSON.stringify({ trashed: true }),
        { "Content-Type": "application/json" },
      );
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
    }
  }

  async list(remotePath: string): Promise<FileMetadata[]> {
    await this.ensureAuth();
    const path = cleanRemotePath(remotePath);

    this.folderCache.clear(); // a folder created meanwhile must not be missed
    const folderIds = await this.folderIds(path.split("/").filter(Boolean), false);
    if (folderIds.length === 0) throw new NotFoundError(path);

    // One entry per name, from the oldest folder first: the one a lookup returns.
    const byName = new Map<string, any>();
    for (const folderId of folderIds) {
      const files = await this.search(
        `'${folderId}' in parents and trashed = false`,
        "id,name,size,modifiedTime,mimeType",
      );
      for (const f of files) if (!byName.has(f.name)) byName.set(f.name, f);
    }
    return [...byName.values()].map((f) =>
      this.toFileMetadata(f, `${path === "/" ? "" : path}/${f.name}`),
    );
  }

  async mkdir(remotePath: string): Promise<void> {
    await this.ensureAuth();
    await this.ensureFolderPath(remotePath);
  }

  async move(fromPath: string, toPath: string): Promise<boolean> {
    await this.ensureAuth();

    const source = await this.find(fromPath);
    if (!source) return false;
    const { id: fileId, parentId: oldParentId } = source;

    const newParentPath = toPath.substring(0, toPath.lastIndexOf("/"));
    const newName = toPath.split("/").pop() || "";

    const newParentId = await this.ensureFolderPath(newParentPath);

    const params: string[] = [];
    if (oldParentId && oldParentId !== newParentId) {
      params.push(`addParents=${newParentId}`, `removeParents=${oldParentId}`);
    }

    await this.apiRequest(
      `${API_BASE}/files/${fileId}?${params.join("&")}`,
      "PATCH",
      JSON.stringify({ name: newName }),
      { "Content-Type": "application/json" },
    );

    // Invalidate folder cache
    this.folderCache.clear();
    return true;
  }

  async getFileInfo(remotePath: string): Promise<FileMetadata> {
    await this.ensureAuth();

    const fileId = await this.resolveFileId(remotePath);
    if (!fileId) throw new NotFoundError(remotePath);

    const response = await this.apiRequest(
      `${API_BASE}/files/${fileId}?fields=id,name,size,modifiedTime,mimeType,sha256Checksum`,
      "GET",
    );

    const data = await response.json();
    return this.toFileMetadata(data, remotePath);
  }

  async exists(remotePath: string): Promise<boolean> {
    await this.ensureAuth();
    try {
      const id = await this.resolveFileId(remotePath);
      return id !== null;
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
  }

  async getQuota(): Promise<QuotaInfo> {
    await this.ensureAuth();

    const response = await this.apiRequest(
      `${API_BASE}/about?fields=storageQuota`,
      "GET",
    );
    const data = await response.json();
    const quota = data.storageQuota || {};

    return {
      used: parseInt(quota.usage || "0", 10),
      total: parseInt(quota.limit || "0", 10),
    };
  }

  getName(): string {
    return "Google Drive";
  }

  getIcon(): string {
    return "chrome://zotcloud/content/icons/gdrive.svg";
  }

  // --- Helpers ---

  private async ensureAuth(): Promise<void> {
    if (!this.token || this.token.expiresAt < Date.now() + 60000) {
      await this.authenticate();
    }
  }

  private async apiRequest(
    url: string,
    method: string,
    body?: any,
    extraHeaders?: Record<string, string>,
    transport: (url: string, init: any) => Promise<Response> = (u, i) => guard(fetch(u, i)),
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token!.accessToken}`,
      ...extraHeaders,
    };

    const send = () => transport(url, { method, headers, body });
    let response = await send();

    if (response.status === 401) {
      // Token expired — refresh and retry
      await this.refreshToken();
      headers.Authorization = `Bearer ${this.token!.accessToken}`;
      response = await send();
    }

    // 308 is how a resumable upload says "send the next chunk".
    if (!response.ok && response.status !== 308) {
      throw await this.apiError(url.split("?")[0], response);
    }

    return response;
  }

  private async apiError(url: string, response: Response): Promise<Error> {
    const text = await response.text();
    let reason = "";
    try { reason = JSON.parse(text).error?.errors?.[0]?.reason || ""; } catch { /* not JSON */ }
    const retryAfter = response.headers.get("Retry-After");

    if (response.status === 404) return new NotFoundError(url);
    if (/^(userRateLimitExceeded|rateLimitExceeded|dailyLimitExceeded)$/.test(reason)) {
      return new RateLimitError(`Google Drive rate limit (${reason})`, parseRetryAfter(retryAfter));
    }
    if (reason === "storageQuotaExceeded") return new QuotaError("Google Drive is full");
    return httpError("Google Drive", "request", response.status, text, retryAfter);
  }

  /** Resolve a path like /ZotCloud/changelog/xxx to a Google Drive file ID */
  private async resolveFileId(remotePath: string): Promise<string | null> {
    return (await this.find(remotePath))?.id ?? null;
  }

  /** Look in every folder with the parent's path, oldest first. */
  private async find(remotePath: string): Promise<{ id: string; parentId: string } | null> {
    const parts = cleanRemotePath(remotePath).split("/").filter(Boolean);
    if (parts.length === 0) return { id: "root", parentId: "" };
    const name = parts.pop()!;

    for (;;) {
      const cached = this.folderCache.size > 0;
      for (const parentId of await this.folderIds(parts, false)) {
        const child = await this.findChild(name, parentId);
        if (child) return { id: child.id, parentId };
      }
      // "Not found" has to be true now, not according to remembered folders.
      if (!cached) return null;
      this.folderCache.clear();
    }
  }

  /** All results of a query, oldest first. Stops early only when asked and something was found. */
  private async search(query: string, fields: string, firstOnly = false): Promise<any[]> {
    const found: any[] = [];
    let pageToken = "";
    do {
      const response = await this.apiRequest(
        `${API_BASE}/files?q=${encodeURIComponent(query)}` +
          `&fields=nextPageToken,incompleteSearch,files(${fields})&orderBy=createdTime&pageSize=1000` +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""),
        "GET",
      );
      const data = await response.json();
      if (data.incompleteSearch) throw new Error("Google Drive returned an incomplete search result");
      found.push(...(data.files || []));
      // A page can be empty and still not be the last one.
      pageToken = data.nextPageToken || "";
    } while (pageToken && !(firstOnly && found.length > 0));
    return found;
  }

  /** The oldest file or folder with this name in a folder. */
  private async findChild(name: string, parentId: string): Promise<any | null> {
    const files = await this.search(
      `name = '${escapeQuery(name)}' and '${parentId}' in parents and trashed = false`,
      "id,mimeType",
      true,
    );
    return files[0] ?? null;
  }

  /** The cached folder may have been trashed or deleted by another device. */
  private async isStillThere(folderId: string, name: string): Promise<boolean> {
    try {
      const response = await this.apiRequest(`${API_BASE}/files/${folderId}?fields=name,trashed`, "GET");
      const data = await response.json();
      return !data.trashed && data.name === name;
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
  }

  /** The ids of every folder with this path, oldest first; empty if there is none. */
  private async folderIds(parts: string[], create: boolean): Promise<string[]> {
    if (parts.length === 0) return ["root"];
    const key = "/" + parts.join("/");
    const name = parts[parts.length - 1];

    const cached = this.folderCache.get(key);
    if (cached) {
      let intact = true;
      for (const id of cached) intact = intact && await this.isStillThere(id, name);
      if (intact) return cached;
      this.folderCache.clear();
    }

    const find = async (): Promise<string[]> => {
      const parents = await this.folderIds(parts.slice(0, -1), create);
      let ids = await this.childFolders(name, parents);
      if (ids.length === 0 && create) {
        const response = await this.apiRequest(
          `${API_BASE}/files`,
          "POST",
          JSON.stringify({ name, mimeType: FOLDER_TYPE, parents: [parents[0]] }),
          { "Content-Type": "application/json" },
        );
        const created = (await response.json()).id;
        // Another device may have created it too: everyone writes to the oldest.
        ids = await this.childFolders(name, parents);
        if (ids.length === 0) ids = [created];
      }
      if (ids.length > 0) this.folderCache.set(key, ids);
      return ids;
    };
    if (!create) return find();

    // Parallel uploads must not create the same folder twice.
    let pending = this.creatingFolders.get(key);
    if (!pending) {
      pending = find().finally(() => this.creatingFolders.delete(key));
      this.creatingFolders.set(key, pending);
    }
    return pending;
  }

  private async childFolders(name: string, parents: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const parentId of parents) {
      const found = await this.search(
        `name = '${escapeQuery(name)}' and '${parentId}' in parents and trashed = false`,
        "id,mimeType",
      );
      ids.push(...found.filter(f => f.mimeType === FOLDER_TYPE).map(f => f.id));
    }
    return ids;
  }

  /** The folder that receives writes: the oldest, created if there is none. */
  private async ensureFolderPath(remotePath: string): Promise<string> {
    return (await this.folderIds(cleanRemotePath(remotePath).split("/").filter(Boolean), true))[0];
  }

  private toFileMetadata(gdriveFile: any, path: string): FileMetadata {
    return {
      name: gdriveFile.name || "",
      path,
      size: parseInt(gdriveFile.size || "0", 10),
      lastModified: gdriveFile.modifiedTime || new Date().toISOString(),
      isDirectory:
        gdriveFile.mimeType === "application/vnd.google-apps.folder",
      sha256: gdriveFile.sha256Checksum,
    };
  }

  private buildMultipartBody(
    boundary: string,
    metadata: string,
    content: Uint8Array,
  ): Uint8Array {
    const metadataPart =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`;
    const contentHeader = `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const closing = `\r\n--${boundary}--`;

    const encoder = new TextEncoder();
    const metadataBytes = encoder.encode(metadataPart);
    const headerBytes = encoder.encode(contentHeader);
    const closingBytes = encoder.encode(closing);

    const result = new Uint8Array(
      metadataBytes.length +
        headerBytes.length +
        content.length +
        closingBytes.length,
    );
    result.set(metadataBytes, 0);
    result.set(headerBytes, metadataBytes.length);
    result.set(content, metadataBytes.length + headerBytes.length);
    result.set(
      closingBytes,
      metadataBytes.length + headerBytes.length + content.length,
    );

    return result;
  }
}
