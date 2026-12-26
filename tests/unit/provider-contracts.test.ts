import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthRequiredError, ConflictError, httpError, NotFoundError, PermanentError, QuotaError, RateLimitError,
} from "../../src/modules/utils/errors";
import { isNotFoundError } from "../../src/modules/utils/transfer";
import { cleanRemotePath, normalizeCloudFolder, safeRelative } from "../../src/modules/utils/remote-path";
import { WebDAVProvider } from "../../src/modules/providers/webdav";
import { DropboxProvider } from "../../src/modules/providers/dropbox";
import { GoogleDriveProvider } from "../../src/modules/providers/google-drive";
import { fakeDrive, stubXHR } from "./fake-cloud";

const text = (b: ArrayBuffer) => new TextDecoder().decode(new Uint8Array(b));
const buffer = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

afterEach(() => { vi.unstubAllGlobals(); });

describe("errors", () => {
  it("only a definite not-found counts as not found", () => {
    expect(isNotFoundError(new NotFoundError("/a"))).toBe(true);
    // Stored lastError keeps only the message.
    expect(isNotFoundError(new Error(new NotFoundError("/a").message))).toBe(true);
    for (const message of [
      "Token refresh failed: 404", "WebDAV PUT /x failed: 404 Not Found",
      "Dropbox API 409 lookup_failed/not_found", "Google Drive API error 500: parent not found",
    ]) {
      expect(isNotFoundError(new Error(message))).toBe(false);
    }
  });

  it("maps statuses to the shared classes", () => {
    expect(httpError("X", "GET", 401)).toBeInstanceOf(AuthRequiredError);
    expect(httpError("X", "PUT", 507)).toBeInstanceOf(QuotaError);
    expect(httpError("X", "PUT", 403)).toBeInstanceOf(PermanentError);
    const limited = httpError("X", "PUT", 429, "", "30") as RateLimitError;
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(30000);
    expect((httpError("X", "GET", 429) as RateLimitError).retryAfterMs).toBeGreaterThan(0);
    // "Unavailable" without a time may concern this request only.
    expect((httpError("X", "GET", 503) as RateLimitError).retryAfterMs).toBe(0);
    expect((httpError("X", "GET", 503, "", "7") as RateLimitError).retryAfterMs).toBe(7000);
  });
});

describe("remote paths", () => {
  it("normalises the cloud folder and refuses the root and dot segments", () => {
    expect(normalizeCloudFolder("ZotCloud")).toBe("/ZotCloud");
    expect(normalizeCloudFolder("/a//b/")).toBe("/a/b");
    for (const bad of ["", "  ", "/", "//", ".", "..", "/a/../b", "a\\b"]) {
      expect(() => normalizeCloudFolder(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("accepts only relative paths from a manifest", () => {
    expect(safeRelative("attachments/Ștefănescu/a..b #1.pdf")).toBe("attachments/Ștefănescu/a..b #1.pdf");
    for (const bad of ["", "/etc/x", "../x", "attachments/../../x", "a/./b", "a\\..\\b", "a\0b", "a//b"]) {
      expect(() => safeRelative(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("cleans a path at the provider boundary", () => {
    expect(cleanRemotePath("/ZotCloud//x/")).toBe("/ZotCloud/x");
    expect(cleanRemotePath("/")).toBe("/");
    expect(() => cleanRemotePath("/ZotCloud/../x")).toThrow();
  });
});

/** In-memory WebDAV server behind Zotero.HTTP.request. */
function fakeDav(options: { etags?: "strong" | "weak" | "none"; honourConditions?: boolean } = {}) {
  const { etags = "strong", honourConditions = true } = options;
  const files = new Map<string, string>();
  const versions = new Map<string, number>();
  const log: Array<{ method: string; path: string; headers: Record<string, string> }> = [];
  const etag = (p: string) =>
    etags === "none" ? null : `${etags === "weak" ? "W/" : ""}"v${versions.get(p)}"`;
  const write = (p: string, data: string) => {
    files.set(p, data);
    versions.set(p, (versions.get(p) || 0) + 1);
  };
  const request = vi.fn(async (method: string, url: string, opts: any) => {
    const path = decodeURIComponent(new URL(url).pathname).replace(/\/+$/, "") || "/";
    log.push({ method, path, headers: opts.headers });
    const reply = (status: number, body = "", headers: Record<string, string> = {}) => ({
      status, statusText: "", responseText: body, response: buffer(body),
      getResponseHeader: (name: string) => headers[name] ?? null,
    });
    const tag = (p: string): Record<string, string> => (etag(p) ? { ETag: etag(p)! } : {});
    if (method === "PROPFIND") {
      return reply(207, '<d:multistatus xmlns:d="DAV:"><d:response><d:href>' + path + "</d:href></d:response></d:multistatus>");
    }
    if (method === "GET") {
      return files.has(path) ? reply(200, files.get(path)!, tag(path)) : reply(404);
    }
    if (method === "PUT") {
      if (honourConditions) {
        if (opts.headers["If-None-Match"] === "*" && files.has(path)) return reply(412);
        if (opts.headers["If-Match"] && opts.headers["If-Match"] !== etag(path)) return reply(412);
      }
      write(path, new TextDecoder().decode(opts.body));
      return reply(201, "", tag(path));
    }
    return reply(204);
  });
  vi.stubGlobal("Zotero", { ...(globalThis as any).Zotero, HTTP: { request } });
  const provider = new WebDAVProvider();
  Object.assign(provider as any, { baseUrl: "https://dav.test", username: "u", password: "p" });
  return { provider, files, write, log };
}

describe("versioned writes (WebDAV)", () => {
  for (const etags of ["strong", "weak", "none"] as const) {
    it(`creates once and replaces only the version that was read (${etags} ETags)`, async () => {
      const { provider, files, write } = fakeDav({ etags });
      await expect(provider.readVersioned("/Z/m.json")).rejects.toBeInstanceOf(NotFoundError);
      const first = await provider.writeVersioned("/Z/m.json", "one", null);
      expect(first).toBeTruthy();
      await expect(provider.writeVersioned("/Z/m.json", "two", null)).rejects.toBeInstanceOf(ConflictError);
      const second = await provider.writeVersioned("/Z/m.json", "two", first);
      write("/Z/m.json", "someone else");
      await expect(provider.writeVersioned("/Z/m.json", "three", second)).rejects.toBeInstanceOf(ConflictError);
      expect(files.get("/Z/m.json")).toBe("someone else");
      const seen = await provider.readVersioned("/Z/m.json");
      expect(text(seen.data)).toBe("someone else");
      await provider.writeVersioned("/Z/m.json", "three", seen.version);
      expect(files.get("/Z/m.json")).toBe("three");
      expect(provider.atomicVersions).toBe(etags === "strong");
    });
  }

  it("sends If-Match and reports a change that happens between the check and the write", async () => {
    const { provider, write, log } = fakeDav();
    const version = await provider.writeVersioned("/Z/m.json", "one", null);
    const put = (provider as any).put.bind(provider);
    (provider as any).put = (...args: unknown[]) => { write("/Z/m.json", "race"); return put(...args); };
    await expect(provider.writeVersioned("/Z/m.json", "two", version)).rejects.toBeInstanceOf(ConflictError);
    expect(log.filter(r => r.method === "PUT").at(-1)!.headers["If-Match"]).toBe(version);
  });
});

describe("versioned writes (Dropbox, by rev)", () => {
  it("uses add for a new file and update with the rev that was read", async () => {
    const modes: any[] = [];
    const handle = vi.fn(async (url: string, init: any) => {
      const arg = JSON.parse(init.headers["Dropbox-API-Arg"]);
      if (url.endsWith("/files/download")) {
        return new Response("data", { headers: { "Dropbox-API-Result": JSON.stringify({ rev: "r1" }) } });
      }
      modes.push([arg.mode, arg.strict_conflict]);
      if (arg.mode.update === "r0") {
        return new Response('{"error_summary":"path/conflict/file/.."}', { status: 409 });
      }
      return new Response(JSON.stringify({ rev: "r2" }));
    });
    vi.stubGlobal("fetch", handle);
    stubXHR(handle);
    const provider = new DropboxProvider();
    (provider as any).token = { accessToken: "t", expiresAt: Date.now() + 3600e3 };
    expect((await provider.readVersioned("/Z/m.json")).version).toBe("r1");
    expect(await provider.writeVersioned("/Z/m.json", "x", null)).toBe("r2");
    await provider.writeVersioned("/Z/m.json", "x", "r1");
    await expect(provider.writeVersioned("/Z/m.json", "x", "r0")).rejects.toBeInstanceOf(ConflictError);
    expect(modes).toEqual([
      [{ ".tag": "add" }, true], [{ ".tag": "update", update: "r1" }, true], [{ ".tag": "update", update: "r0" }, true],
    ]);
  });
});

describe("versioned writes (compare before write)", () => {
  it("refuses to overwrite content that changed (Google Drive)", async () => {
    const drive = fakeDrive();
    vi.stubGlobal("fetch", drive.fetch);
    const provider = new GoogleDriveProvider();
    (provider as any).token = { accessToken: "t", expiresAt: Date.now() + 3600e3 };
    await provider.upload("/Z/m.json", "old");
    const { version } = await provider.readVersioned("/Z/m.json");
    await provider.upload("/Z/m.json", "changed elsewhere");
    await expect(provider.writeVersioned("/Z/m.json", "mine", version)).rejects.toBeInstanceOf(ConflictError);
    await expect(provider.writeVersioned("/Z/m.json", "mine", null)).rejects.toBeInstanceOf(ConflictError);
    expect(text(await provider.download("/Z/m.json"))).toBe("changed elsewhere");
    await provider.writeVersioned("/Z/n.json", "mine", null);
    expect(text(await provider.download("/Z/n.json"))).toBe("mine");
    expect(provider.atomicVersions).toBe(false);
  });
});
