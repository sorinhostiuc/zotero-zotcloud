import {
  AuthOptions, checkUnchanged, CloudProvider, contentVersion, readIfPresent, VersionedData,
} from "./provider";
import { AuthToken, FileMetadata, QuotaInfo } from "../core/types";
import {
  OAuthConfig,
  startOAuthFlow,
  refreshAccessToken,
  storeTokens,
  loadTokens,
  removeTokens,
} from "./oauth-helper";
import { log, logError } from "../utils/logger";
import { AuthRequiredError, guard, readBody, TransferOptions } from "../utils/transfer";
import { NotFoundError } from "../utils/errors";
import { cleanRemotePath } from "../utils/remote-path";

/**
 * Google Drive provider.
 * Uses Google Drive API v3 (REST) with OAuth 2.0.
 *
 * File layout: Uses a dedicated "ZotCloud" folder in user's Drive root.
 * Upload: Multipart for <5MB, resumable for larger files.
 * Rate limits: 12,000 requests/day, 1,000 requests/100s/user.
 */

const API_BASE = "https://www.googleapis.com/drive/v3";
const UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_TYPE = "application/vnd.google-apps.folder";

export class GoogleDriveProvider implements CloudProvider {
  private token: AuthToken | null = null;
  private folderCache = new Map<string, string>(); // folder path → id; files are never cached
  private creatingFolders = new Map<string, Promise<string | null>>();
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
    Zotero.Prefs.set("extensions.zotcloud.gdrive.clientSecret", clientSecret);
  }

  async authenticate(options: AuthOptions = {}): Promise<AuthToken> {
    // Load credentials from prefs
    this.oauthConfig.clientId =
      (Zotero.Prefs.get("extensions.zotcloud.gdrive.clientId") as string) || "";
    this.oauthConfig.clientSecret =
      (Zotero.Prefs.get("extensions.zotcloud.gdrive.clientSecret") as string) || "";

    if (!this.oauthConfig.clientId) {
      throw new Error(
        "Google Drive client ID not configured. Create a project at console.cloud.google.com, " +
        "enable Drive API, create OAuth credentials, and add your email as a test user.",
      );
    }

    // Try loading existing tokens
    const stored = loadTokens("GoogleDrive");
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
        storeTokens("GoogleDrive", this.token);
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
    storeTokens("GoogleDrive", this.token);
    log("Google Drive: authenticated successfully");
    return this.token;
  }

  async refreshToken(): Promise<AuthToken> {
    if (!this.token?.refreshToken) {
      return this.authenticate();
    }
    this.token = await refreshAccessToken(
      this.oauthConfig,
      this.token.refreshToken,
    );
    storeTokens("GoogleDrive", this.token);
    return this.token;
  }

  async disconnect(): Promise<void> {
    removeTokens("GoogleDrive");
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
  ): Promise<FileMetadata> {
    await this.ensureAuth();

    const parentPath = remotePath.substring(0, remotePath.lastIndexOf("/"));
    const fileName = remotePath.split("/").pop() || "";
    const parentId = await this.ensureFolderPath(parentPath);

    // Check if file already exists
    const existingId: string | undefined = (await this.findChild(fileName, parentId))?.id;
    const body =
      typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);

    if (existingId) {
      // Update existing file
      const response = await this.apiRequest(
        `${UPLOAD_BASE}/files/${existingId}?uploadType=media`,
        "PATCH",
        body,
        { "Content-Type": "application/octet-stream" },
      );
      const result = await response.json();
      return this.toFileMetadata(result, remotePath);
    }

    // Create new file (multipart upload)
    const metadata = JSON.stringify({
      name: fileName,
      parents: [parentId],
    });

    const boundary = "zotcloud_boundary_" + Date.now();
    const multipartBody = this.buildMultipartBody(
      boundary,
      metadata,
      body,
    );

    const response = await this.apiRequest(
      `${UPLOAD_BASE}/files?uploadType=multipart`,
      "POST",
      multipartBody,
      {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
    );

    const result = await response.json();
    return this.toFileMetadata(result, remotePath);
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
      options,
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
    await checkUnchanged(remotePath, expected, await readIfPresent(() => this.readVersioned(remotePath)));
    await this.upload(remotePath, data);
    return contentVersion(data);
  }

  async delete(remotePath: string): Promise<void> {
    await this.ensureAuth();

    const fileId = await this.resolveFileId(remotePath);
    if (!fileId) return; // Already gone

    await this.apiRequest(`${API_BASE}/files/${fileId}`, "DELETE");
  }

  async list(remotePath: string): Promise<FileMetadata[]> {
    await this.ensureAuth();
    const path = cleanRemotePath(remotePath);

    const folderId = await this.folderId(path.split("/").filter(Boolean), false);
    if (!folderId) throw new NotFoundError(path);

    const files = await this.search(
      `'${folderId}' in parents and trashed = false`,
      "id,name,size,modifiedTime,mimeType",
    );
    // One entry per name, the oldest: the one a lookup by path returns.
    const byName = new Map<string, any>();
    for (const f of files) if (!byName.has(f.name)) byName.set(f.name, f);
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

    const fileId = await this.resolveFileId(fromPath);
    if (!fileId) return false;

    const oldParentPath = fromPath.substring(0, fromPath.lastIndexOf("/"));
    const newParentPath = toPath.substring(0, toPath.lastIndexOf("/"));
    const newName = toPath.split("/").pop() || "";

    const oldParentId = await this.resolveFileId(oldParentPath);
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
      `${API_BASE}/files/${fileId}?fields=id,name,size,modifiedTime,mimeType`,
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
    transfer?: TransferOptions,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token!.accessToken}`,
      ...extraHeaders,
    };

    const send = () => {
      const request = fetch(url, { method, headers, body });
      return transfer ? guard(request, transfer.token) : request;
    };
    let response = await send();

    if (response.status === 401) {
      // Token expired — refresh and retry
      await this.refreshToken();
      headers.Authorization = `Bearer ${this.token!.accessToken}`;
      response = await send();
    }

    if (response.status === 404 && method !== "DELETE") {
      throw new NotFoundError(url.split("?")[0]);
    }
    if (!response.ok && method !== "DELETE") {
      const errorText = await response.text();
      throw new Error(`Google Drive API error ${response.status}: ${errorText}`);
    }

    return response;
  }

  /** Resolve a path like /ZotCloud/changelog/xxx to a Google Drive file ID */
  private async resolveFileId(remotePath: string): Promise<string | null> {
    const parts = cleanRemotePath(remotePath).split("/").filter(Boolean);
    if (parts.length === 0) return "root";

    const parentId = await this.folderId(parts.slice(0, -1), false);
    if (!parentId) return null;
    return (await this.findChild(parts[parts.length - 1], parentId))?.id ?? null;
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
    const escaped = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const files = await this.search(
      `name = '${escaped}' and '${parentId}' in parents and trashed = false`,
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

  private async folderId(parts: string[], create: boolean): Promise<string | null> {
    if (parts.length === 0) return "root";
    const key = "/" + parts.join("/");
    const name = parts[parts.length - 1];

    const cached = this.folderCache.get(key);
    if (cached) {
      if (await this.isStillThere(cached, name)) return cached;
      this.folderCache.clear();
    }

    const find = async (): Promise<string | null> => {
      const parentId = await this.folderId(parts.slice(0, -1), create);
      if (!parentId) return null;
      let id: string | null = (await this.findChild(name, parentId))?.id ?? null;
      if (!id && create) {
        const response = await this.apiRequest(
          `${API_BASE}/files`,
          "POST",
          JSON.stringify({ name, mimeType: FOLDER_TYPE, parents: [parentId] }),
          { "Content-Type": "application/json" },
        );
        const created = (await response.json()).id;
        // Another device may have created it too: everyone uses the oldest.
        id = (await this.findChild(name, parentId))?.id ?? created;
      }
      if (id) this.folderCache.set(key, id);
      return id;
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

  /** Ensure a folder path exists, creating missing folders */
  private async ensureFolderPath(remotePath: string): Promise<string> {
    return (await this.folderId(cleanRemotePath(remotePath).split("/").filter(Boolean), true))!;
  }

  private toFileMetadata(gdriveFile: any, path: string): FileMetadata {
    return {
      name: gdriveFile.name || "",
      path,
      size: parseInt(gdriveFile.size || "0", 10),
      lastModified: gdriveFile.modifiedTime || new Date().toISOString(),
      isDirectory:
        gdriveFile.mimeType === "application/vnd.google-apps.folder",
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
