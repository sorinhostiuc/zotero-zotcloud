import {
  AuthOptions, checkUnchanged, CloudProvider, contentVersion, pieceOptions, readIfPresent, toBytes, uploadRequest,
  VersionedData, ServerClock,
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
import { log } from "../utils/logger";
import { AuthRequiredError, guard, readBody, TransferOptions } from "../utils/transfer";
import {
  ConflictError, httpError, NotFoundError, parseRetryAfter, PermanentError, QuotaError, RateLimitError,
} from "../utils/errors";
import { cleanRemotePath, deletablePath } from "../utils/remote-path";

/**
 * Dropbox provider.
 * Uses Dropbox API v2 with OAuth 2.0 (PKCE — no client secret needed).
 *
 * Upload: one request up to 8 MB, an upload session above that.
 * Special: Supports content hashing natively (dropbox_content_hash).
 */

const API_BASE = "https://api.dropboxapi.com/2";
const CONTENT_BASE = "https://content.dropboxapi.com/2";

/** Header values must be ASCII: Dropbox asks for \uXXXX escapes from 0x7F up. */
function apiArg(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

/** Dropbox answers 409 for every domain error: the tag says which one. */
async function dropboxError(what: string, response: Response, path: string): Promise<Error> {
  const text = await response.text();
  let summary = "";
  let retryAfter = response.headers.get("Retry-After");
  try {
    const body = JSON.parse(text);
    summary = body.error_summary || "";
    retryAfter = retryAfter || body.error?.retry_after;
  } catch { /* not JSON */ }

  if (response.status === 409) {
    // Not "lookup_failed/not_found": that is a lost upload session, not a file.
    if (/^(path|path_lookup|from_lookup)\/not_found\b/.test(summary)) return new NotFoundError(path);
    if (/^(path|to)\/conflict\b/.test(summary)) return new ConflictError(path);
    if (/insufficient_(space|quota)/.test(summary)) return new QuotaError(`Dropbox is full: ${path}`);
    if (/too_many_(write_operations|requests)/.test(summary)) {
      return new RateLimitError(`Dropbox ${what}: ${summary}`, parseRetryAfter(retryAfter));
    }
    return new PermanentError(`Dropbox ${what} failed: ${summary || text} (${path})`);
  }
  return httpError("Dropbox", what, response.status, text, retryAfter);
}

export class DropboxProvider implements CloudProvider {
  private clock = new ServerClock();
  private token: AuthToken | null = null;
  readonly atomicVersions = true; // by rev
  /** Also the largest single-request upload. Sessions want multiples of 4 MB. */
  private chunkSize = 8 * 1024 * 1024;

  private readonly oauthConfig: OAuthConfig = {
    providerName: "Dropbox",
    authUrl: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl: "https://api.dropboxapi.com/oauth2/token",
    clientId: "",
    scopes: [],
    redirectPort: 23121,
    usePKCE: true, // Dropbox supports PKCE, no client secret needed
    extraAuthParams: { token_access_type: "offline" },
  };

  setCredentials(clientId: string) {
    this.oauthConfig.clientId = clientId;
    Zotero.Prefs.set("extensions.zotcloud.dropbox.clientId", clientId);
  }

  async authenticate(options: AuthOptions = {}): Promise<AuthToken> {
    this.oauthConfig.clientId =
      (Zotero.Prefs.get("extensions.zotcloud.dropbox.clientId") as string) || "";

    if (!this.oauthConfig.clientId) {
      throw new Error("Dropbox app key not configured. Create an app at dropbox.com/developers");
    }

    const epoch = tokenEpoch("Dropbox");
    const stored = await loadTokens("Dropbox");
    if (stored && stored.expiresAt > Date.now() + 60000) {
      this.token = stored;
      return stored;
    }

    if (stored?.refreshToken) {
      try {
        this.token = await refreshAccessToken(this.oauthConfig, stored.refreshToken);
        await this.keepRefreshed(epoch);
        return this.token;
      } catch (err) {
        // Offline or expired: a background sync must never open the browser.
        if (!options.interactive) throw err;
      }
    }
    if (!options.interactive) throw new AuthRequiredError("Dropbox");

    this.token = await startOAuthFlow(this.oauthConfig);
    await storeTokens("Dropbox", this.token);
    log("Dropbox: authenticated");
    return this.token;
  }

  async refreshToken(): Promise<AuthToken> {
    if (!this.token?.refreshToken) return this.authenticate();
    const epoch = tokenEpoch("Dropbox");
    this.token = await refreshAccessToken(this.oauthConfig, this.token.refreshToken);
    await this.keepRefreshed(epoch);
    return this.token!;
  }

  /** Disconnect may have happened while the refresh was running. */
  private async keepRefreshed(epoch: number): Promise<void> {
    if (await storeTokens("Dropbox", this.token!, epoch)) return;
    this.token = null;
    throw new AuthRequiredError("Dropbox");
  }

  async disconnect(): Promise<void> {
    if (this.token) {
      try {
        await this.rpc("auth/token/revoke", null, "");
      } catch { /* best effort */ }
    }
    await removeTokens("Dropbox");
    this.token = null;
  }

  isAuthenticated(): boolean {
    return this.token !== null && this.token.expiresAt > Date.now();
  }

  async upload(remotePath: string, data: ArrayBuffer | string, options?: TransferOptions): Promise<FileMetadata> {
    const result = await this.put(cleanRemotePath(remotePath), toBytes(data), { ".tag": "overwrite" }, false, options);
    return this.toFileMetadata(result);
  }

  async download(remotePath: string, options: TransferOptions = {}): Promise<ArrayBuffer> {
    return readBody(await this.get(cleanRemotePath(remotePath), options), options);
  }

  async readVersioned(remotePath: string): Promise<VersionedData> {
    const response = await this.get(cleanRemotePath(remotePath));
    let rev: string | null = null;
    try { rev = JSON.parse(response.headers.get("Dropbox-API-Result") || "{}").rev || null; } catch { /* by content */ }
    const data = await readBody(response);
    return { data, version: rev ?? await contentVersion(data) };
  }

  async writeVersioned(
    remotePath: string,
    data: ArrayBuffer | string,
    expected: string | null,
  ): Promise<string | null> {
    let mode: Record<string, string> = { ".tag": "add" };
    if (expected !== null && !expected.startsWith("sha256:")) {
      mode = { ".tag": "update", update: expected };
    } else if (expected !== null) {
      // No rev was reported when reading: compare, then update the rev seen now.
      const current = await readIfPresent(() => this.readVersioned(remotePath));
      await checkUnchanged(remotePath, expected, current);
      mode = current!.version === expected
        ? { ".tag": "overwrite" }
        : { ".tag": "update", update: current!.version! };
    }
    const result = await this.put(cleanRemotePath(remotePath), toBytes(data), mode, true);
    return result.rev || null;
  }

  async delete(remotePath: string): Promise<void> {
    const path = deletablePath(remotePath);
    try {
      await this.rpc("files/delete_v2", { path }, path);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
    }
  }

  async list(remotePath: string): Promise<FileMetadata[]> {
    const path = cleanRemotePath(remotePath);
    let data = await this.rpc("files/list_folder", { path: path === "/" ? "" : path, limit: 2000 }, path);
    const entries: any[] = [...data.entries];
    // The limit is approximate: only has_more says whether this was everything.
    while (data.has_more) {
      data = await this.rpc("files/list_folder/continue", { cursor: data.cursor }, path);
      entries.push(...data.entries);
    }
    return entries.map((entry: any) => this.toFileMetadata(entry));
  }

  async copy(fromPath: string, toPath: string): Promise<boolean> {
    const from = cleanRemotePath(fromPath);
    const to = cleanRemotePath(toPath);

    // Ensure destination folder exists
    await this.mkdir(to.substring(0, to.lastIndexOf("/")) || "/");

    await this.rpc("files/copy_v2", {
      from_path: from,
      to_path: to,
      autorename: false,
      allow_ownership_transfer: false,
    }, from);

    return true;
  }

  async mkdir(remotePath: string): Promise<void> {
    const path = cleanRemotePath(remotePath);
    if (path === "/") return;
    const response = await this.request(`${API_BASE}/files/create_folder_v2`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, autorename: false }),
    });
    if (response.ok) return;
    const text = await response.clone().text();
    if (text.includes("path/conflict/folder")) return; // already there
    throw await dropboxError("create folder", response, path);
  }

  async serverTime(path: string): Promise<number | null> {
    return this.clock.ask(() => this.getFileInfo(path));
  }

  async getFileInfo(remotePath: string): Promise<FileMetadata> {
    const path = cleanRemotePath(remotePath);
    return this.toFileMetadata(await this.rpc("files/get_metadata", { path }, path));
  }

  async exists(remotePath: string): Promise<boolean> {
    try {
      await this.getFileInfo(remotePath);
      return true;
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
  }

  async getQuota(): Promise<QuotaInfo> {
    const data = await this.rpc("users/get_space_usage", null, "");
    return {
      used: data.used || 0,
      total: data.allocation?.allocated || 0,
    };
  }

  getName(): string { return "Dropbox"; }
  getIcon(): string { return "chrome://zotcloud/content/icons/dropbox.svg"; }

  private async ensureAuth(): Promise<void> {
    if (!this.token || this.token.expiresAt < Date.now() + 60000) {
      await this.authenticate();
    }
  }

  /** POST with the token; one retry after refreshing an expired one. */
  private async request(
    url: string,
    init: { headers?: Record<string, string>; body?: BodyInit },
    transport: (url: string, init: any) => Promise<Response> = (u, i) => guard(fetch(u, i)),
  ): Promise<Response> {
    await this.ensureAuth();
    const send = () => transport(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token!.accessToken}`, ...init.headers },
      body: init.body,
    });
    let response = await send();
    if (response.status === 401) {
      await this.refreshToken();
      response = await send();
    }
    this.clock.note(response.headers.get("Date"));
    return response;
  }

  /** An RPC endpoint. Calls without arguments send the JSON value null. */
  private async rpc(endpoint: string, args: unknown, path: string): Promise<any> {
    const response = await this.request(`${API_BASE}/${endpoint}`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args ?? null),
    });
    if (!response.ok) throw await dropboxError(endpoint, response, path);
    return response.json();
  }

  private async get(path: string, options: TransferOptions = {}): Promise<Response> {
    const response = await this.request(
      `${CONTENT_BASE}/files/download`,
      { headers: { "Dropbox-API-Arg": apiArg({ path }) } },
      (u, i) => guard(fetch(u, i), options.token),
    );
    if (!response.ok) throw await dropboxError("download", response, path);
    return response;
  }

  /** A content-upload endpoint: arguments in a header, bytes in the body. */
  private async send(
    endpoint: string, args: unknown, chunk: Uint8Array, path: string, options: TransferOptions = {},
  ): Promise<any> {
    const response = await this.request(
      `${CONTENT_BASE}/${endpoint}`,
      {
        headers: { "Content-Type": "application/octet-stream", "Dropbox-API-Arg": apiArg(args) },
        body: chunk as BodyInit,
      },
      (url, init) => uploadRequest(url, init, options),
    );
    if (!response.ok) throw await dropboxError(endpoint, response, path);
    const text = await response.text(); // append_v2 has no result
    return text ? JSON.parse(text) : null;
  }

  private async put(
    path: string,
    body: Uint8Array,
    mode: Record<string, string>,
    strict = false,
    options: TransferOptions = {},
  ): Promise<any> {
    const commit = { path, mode, autorename: false, mute: true, strict_conflict: strict };
    const size = this.chunkSize;
    const piece = (offset: number) => pieceOptions(options, offset, body.byteLength);
    if (body.byteLength <= size) return this.send("files/upload", commit, body, path, options);

    // files/upload refuses more than 150 MB. Nothing appears before "finish".
    const start = await this.send("files/upload_session/start", { close: false }, body.subarray(0, size), path, piece(0));
    let offset = size;
    const cursor = () => ({ session_id: start.session_id, offset });
    while (body.byteLength - offset > size) {
      await this.send(
        "files/upload_session/append_v2",
        { cursor: cursor(), close: false },
        body.subarray(offset, offset + size),
        path,
        piece(offset),
      );
      offset += size;
    }
    return this.send("files/upload_session/finish", { cursor: cursor(), commit }, body.subarray(offset), path, piece(offset));
  }

  private toFileMetadata(entry: any): FileMetadata {
    return {
      name: entry.name || "",
      path: entry.path_display || entry.path_lower || "",
      size: entry.size || 0,
      lastModified: entry.server_modified || entry.client_modified || new Date().toISOString(),
      isDirectory: entry[".tag"] === "folder",
      dropboxHash: entry.content_hash,
    };
  }
}
