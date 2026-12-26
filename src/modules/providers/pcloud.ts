import {
  AuthOptions, checkUnchanged, CloudProvider, contentVersion, readIfPresent, toBytes, uploadRequest,
  VersionedData, ServerClock,
} from "./provider";
import { TransferCancelledError } from "../core/transfer-monitor";
import { AuthToken, FileMetadata, QuotaInfo } from "../core/types";
import {
  OAuthConfig,
  startOAuthFlow,
  storeTokens,
  loadTokens,
  removeTokens,
  tokenEpoch,
} from "./oauth-helper";
import { getSecret, removeSecret, SECRETS, setSecret } from "../core/credentials";
import { log } from "../utils/logger";
import { AuthRequiredError, guard, readBody, TransferOptions } from "../utils/transfer";
import {
  httpError, NotFoundError, PermanentError, QuotaError, RateLimitError,
} from "../utils/errors";
import { cleanRemotePath, deletablePath } from "../utils/remote-path";

/**
 * pCloud provider.
 * Uses pCloud REST API with OAuth 2.0.
 * Dual datacenter: api.pcloud.com (US) / eapi.pcloud.com (EU).
 * Every answer is HTTP 200 with a "result" code; 0 is success.
 */

/** The only hosts that may receive a pCloud token. */
const PCLOUD_HOSTS: Record<string, string> = {
  "api.pcloud.com": "https://api.pcloud.com",
  "eapi.pcloud.com": "https://eapi.pcloud.com",
};

/** The token may name the API host of its region. */
type PCloudToken = AuthToken & { apiHost?: string };

/** "Log in required", "Log in failed", "Invalid access_token". */
const TOKEN_REFUSED = [1000, 2000, 2094];

function pcloudError(method: string, path: string, data: any): Error {
  const message = `pCloud ${method} failed: ${data.error || "unknown error"} (result ${data.result})`;
  switch (data.result) {
    case 1000: case 2000: case 2094: return new AuthRequiredError("pCloud");
    case 2002: case 2005: case 2009: return new NotFoundError(path);
    case 2008: return new QuotaError("pCloud is full");
    case 4000: return new RateLimitError(message, 30000);
    case 2001: case 2003: case 2004: case 2006: case 2010: return new PermanentError(message);
    default: return new Error(message);
  }
}

export class PCloudProvider implements CloudProvider {
  private clock = new ServerClock();
  private token: PCloudToken | null = null;
  private apiBase: string | null = null;
  readonly atomicVersions = false; // no conditional uploads

  private readonly oauthConfig: OAuthConfig = {
    providerName: "pCloud",
    authUrl: "https://my.pcloud.com/oauth2/authorize",
    tokenUrl: "https://api.pcloud.com/oauth2_token",
    regionalTokenUrls: {
      "api.pcloud.com": "https://api.pcloud.com/oauth2_token",
      "eapi.pcloud.com": "https://eapi.pcloud.com/oauth2_token",
    },
    clientId: "",
    clientSecret: "",
    scopes: [],
    redirectPort: 23122,
    usePKCE: false,
  };

  setCredentials(clientId: string, clientSecret: string) {
    this.oauthConfig.clientId = clientId;
    this.oauthConfig.clientSecret = clientSecret;
    Zotero.Prefs.set("extensions.zotcloud.pcloud.clientId", clientId);
    void setSecret(SECRETS.pcloudClientSecret, clientSecret);
  }

  async authenticate(options: AuthOptions = {}): Promise<AuthToken> {
    this.oauthConfig.clientId =
      (Zotero.Prefs.get("extensions.zotcloud.pcloud.clientId") as string) || "";
    this.oauthConfig.clientSecret = (await getSecret(SECRETS.pcloudClientSecret)) || "";

    if (!this.oauthConfig.clientId) {
      throw new Error("pCloud app key not configured. Create an app at docs.pcloud.com");
    }

    const stored = await loadTokens("pCloud");
    // pCloud tokens do not expire; expiresAt is only the generic one-hour default.
    // Treating it as real reopened the sign-in page on every later start.
    if (stored && (!options.interactive || stored.expiresAt > Date.now() + 60000)) {
      this.token = stored;
      await this.detectDatacenter();
      return stored;
    }

    if (!options.interactive) throw new AuthRequiredError("pCloud");

    this.token = await startOAuthFlow(this.oauthConfig);
    await storeTokens("pCloud", this.token);
    await this.detectDatacenter();
    log("pCloud: authenticated");
    return this.token;
  }

  async refreshToken(): Promise<AuthToken> {
    // pCloud tokens don't expire (lifetime), but reconnect if needed
    return this.authenticate();
  }

  async disconnect(): Promise<void> {
    await removeTokens("pCloud");
    await removeSecret(SECRETS.pcloudClientSecret);
    this.token = null;
  }

  isAuthenticated(): boolean {
    return this.token !== null;
  }

  async upload(remotePath: string, data: ArrayBuffer | string, options?: TransferOptions): Promise<FileMetadata> {
    const path = cleanRemotePath(remotePath);
    const parentPath = path.substring(0, path.lastIndexOf("/")) || "/";
    const fileName = path.split("/").pop() || "";

    // Ensure parent folder exists
    await this.mkdir(parentPath);

    // Built by hand: the plugin sandbox has no FormData.
    const body = toBytes(data);
    const boundary = "zotcloud_boundary_" + Date.now() + Math.random().toString(36).slice(2);
    const quoted = fileName.replace(/["\r\n]/g, c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quoted}"\r\n` +
      "Content-Type: application/octet-stream\r\n\r\n",
    );
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
    const multipart = new Uint8Array(head.length + body.length + tail.length);
    multipart.set(head, 0);
    multipart.set(body, head.length);
    multipart.set(tail, head.length + body.length);

    const result = await this.call(
      "uploadfile",
      { path: parentPath, filename: fileName, nopartial: "1" },
      parentPath,
      {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body: multipart,
        options,
      },
    );

    const meta = result.metadata?.[0];
    if (!meta || (meta.size !== undefined && meta.size !== body.byteLength)) {
      throw new Error(`pCloud upload failed: ${path} was not stored completely`);
    }
    // A name with a quote cannot be written in the header: rename what was stored.
    if (meta.name !== undefined && meta.name !== fileName) {
      await this.call("renamefile", { fileid: String(meta.fileid), topath: path }, path);
    }
    return {
      name: fileName,
      path: remotePath,
      size: body.byteLength,
      lastModified: meta.modified || new Date().toISOString(),
      isDirectory: false,
    };
  }

  async download(remotePath: string, options: TransferOptions = {}): Promise<ArrayBuffer> {
    const path = cleanRemotePath(remotePath);

    // Get file link first
    const linkData = await guard(this.call("getfilelink", { path }, path), options.token);

    const downloadUrl = `https://${linkData.hosts[0]}${linkData.path}`;
    // The link needs no token: nothing else would stop this after shutdown.
    if ((this as { sealed?: boolean }).sealed) throw new TransferCancelledError();
    const response = await guard(fetch(downloadUrl), options.token);
    // Not a NotFoundError: the file exists, only this link failed.
    if (!response.ok) throw new Error(`pCloud download failed: ${response.status}`);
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
    const path = deletablePath(remotePath);
    // deletefile answers "not found" for a folder as well.
    for (const method of ["deletefile", "deletefolderrecursive"]) {
      try {
        await this.call(method, { path }, path);
        return;
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
  }

  async list(remotePath: string): Promise<FileMetadata[]> {
    const path = cleanRemotePath(remotePath);
    const data = await this.call("listfolder", { path }, path);
    if (!Array.isArray(data.metadata?.contents)) {
      throw new Error(`pCloud listfolder failed: no contents for ${path}`);
    }

    return data.metadata.contents.map((item: any) => ({
      name: item.name,
      path: `${path === "/" ? "" : path}/${item.name}`,
      size: item.size || 0,
      lastModified: item.modified || new Date().toISOString(),
      isDirectory: item.isfolder || false,
    }));
  }

  async copy(fromPath: string, toPath: string): Promise<boolean> {
    const from = cleanRemotePath(fromPath);
    const to = cleanRemotePath(toPath);

    // Ensure destination folder exists
    await this.mkdir(to.substring(0, to.lastIndexOf("/")) || "/");

    await this.call("copyfile", { path: from, topath: to, noover: "1" }, from);
    return true;
  }

  async mkdir(remotePath: string): Promise<void> {
    const path = cleanRemotePath(remotePath);
    if (path === "/") return;
    try {
      await this.call("createfolderifnotexists", { path }, path);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
      // The parent is missing: pCloud creates one level at a time.
      await this.mkdir(path.substring(0, path.lastIndexOf("/")) || "/");
      await this.call("createfolderifnotexists", { path }, path);
    }
  }

  async serverTime(path: string): Promise<number | null> {
    return this.clock.ask(() => this.getFileInfo(path));
  }

  async getFileInfo(remotePath: string): Promise<FileMetadata> {
    const path = cleanRemotePath(remotePath);
    const data = await this.call("stat", { path }, path);

    return {
      name: data.metadata?.name || "",
      path: remotePath,
      size: data.metadata?.size || 0,
      lastModified: data.metadata?.modified || new Date().toISOString(),
      isDirectory: data.metadata?.isfolder || false,
    };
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
    const data = await this.call("userinfo", {}, "/");
    return {
      used: data.usedquota || 0,
      total: data.quota || 0,
    };
  }

  getName(): string { return "pCloud"; }
  getIcon(): string { return "chrome://zotcloud/content/icons/pcloud.svg"; }

  private async ensureAuth(): Promise<void> {
    if (!this.token) await this.authenticate();
  }

  /**
   * The region is settled at the first request, not at sign-in: an offline
   * start must not fail or pick a host by guess.
   */
  private async detectDatacenter(): Promise<void> {
    this.apiBase = null;
  }

  /** The host named by the token, else the one that worked last, else US. */
  private async host(): Promise<string> {
    await this.ensureAuth();
    if (this.apiBase) return this.apiBase;

    const named = this.token!.apiHost;
    if (!named) return PCLOUD_HOSTS["api.pcloud.com"];
    const host = named.replace(/^https:\/\//, "").replace(/\/+$/, "");
    if (!Object.prototype.hasOwnProperty.call(PCLOUD_HOSTS, host)) {
      throw new PermanentError(`Refusing to send the pCloud token to "${named}"`);
    }
    return PCLOUD_HOSTS[host];
  }

  /** The token goes in a header only, never in the URL. */
  private async request(
    base: string,
    method: string,
    params: Record<string, string>,
    init: { method?: string; headers?: Record<string, string>; body?: Uint8Array; options?: TransferOptions } = {},
  ): Promise<any> {
    const query = new URLSearchParams(params).toString();
    const url = `${base}/${method}?${query}`;
    const headers = { Authorization: `Bearer ${this.token!.accessToken}`, ...init.headers };
    const verb = init.method || "GET";
    const response = await (init.body
      ? uploadRequest(url, { method: verb, headers, body: init.body }, init.options)
      : guard(fetch(url, { method: verb, headers })));
    this.clock.note(response.headers.get("Date"));
    if (!response.ok) {
      throw httpError("pCloud", method, response.status, "", response.headers.get("Retry-After"));
    }
    return response.json();
  }

  private async call(
    method: string,
    params: Record<string, string>,
    path: string,
    init?: { method?: string; headers?: Record<string, string>; body?: Uint8Array; options?: TransferOptions },
  ): Promise<any> {
    const base = await this.host();
    let used = base;
    let data = await this.request(used, method, params, init);
    // A token of the other region is refused here. Nothing was done, so ask there.
    if (TOKEN_REFUSED.includes(data.result)) {
      used = Object.values(PCLOUD_HOSTS).find(h => h !== base)!;
      data = await this.request(used, method, params, init);
    }
    if (!TOKEN_REFUSED.includes(data.result) && this.apiBase !== used) {
      this.apiBase = used;
      log(`pCloud: using ${used}`);
    }
    if (data.result !== 0) throw pcloudError(method, path, data);
    return data;
  }
}
