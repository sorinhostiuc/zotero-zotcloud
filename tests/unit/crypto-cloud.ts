/** An in-memory service that remembers every name and byte it was sent, and profiles of several computers. */
import { useLogins } from "./credential-helpers";
import * as helpers from "./credential-helpers";
import { cleanRemotePath } from "../../src/modules/utils/remote-path";
import { checkUnchanged, contentVersion, readIfPresent, toBytes } from "../../src/modules/providers/provider";
import * as errorClasses from "../../src/modules/utils/errors";

export const utf8 = (s: string) => new TextEncoder().encode(s);
export const str = (data: ArrayBuffer | Uint8Array) => new TextDecoder().decode(data);

export class MemoryCloud {
  files = new Map<string, { data: Uint8Array; version: number }>();
  dirs = new Set<string>();
  requests: Array<{ op: string; path: string }> = [];
  /** Names and contents, everything that ever reached the server. */
  received: Uint8Array[] = [];
  /** Runs before a request takes effect; may throw or change the cloud. */
  before: (op: string, path: string, data?: Uint8Array) => void | Promise<void> = () => {};
  private count = 0;

  put(path: string, data: Uint8Array | string): void {
    this.files.set(path, { data: typeof data === "string" ? utf8(data) : new Uint8Array(data), version: ++this.count });
  }
  get(path: string): Uint8Array { return this.files.get(path)!.data; }
  paths(): string[] { return [...this.files.keys()].sort(); }
  writes(): string[] {
    return this.requests.filter(r => /^(PUT|DELETE|MKDIR|MOVE|COPY)$/.test(r.op)).map(r => `${r.op} ${r.path}`);
  }

  /** `errors`: the classes of the copy of ZotCloud that will use it. */
  provider({ atomic = true, streams = false, errors = errorClasses } = {}): any {
    const { ConflictError, NotFoundError } = errors;
    const cloud = this;
    const ask = async (op: string, path: string, data?: Uint8Array) => {
      path = cleanRemotePath(path);
      await cloud.before(op, path, data);
      cloud.requests.push({ op, path });
      cloud.received.push(utf8(path));
      if (data) cloud.received.push(data.slice());
      return path;
    };
    const info = (path: string) => {
      const file = cloud.files.get(path);
      if (!file && !cloud.dirs.has(path)) throw new NotFoundError(path);
      return {
        name: path.split("/").pop()!, path: `/server/prefix${path}`, size: file?.data.length ?? 0,
        lastModified: "2026-01-01T00:00:00Z", isDirectory: !file, etag: file && `v${file.version}`,
        sha256: file && "f".repeat(64),
      };
    };
    const addDirs = (path: string) => {
      const parts = path.split("/").filter(Boolean);
      parts.forEach((_, i) => cloud.dirs.add(`/${parts.slice(0, i + 1).join("/")}`));
    };
    const store = (path: string, data: Uint8Array) => {
      addDirs(path.slice(0, path.lastIndexOf("/")));
      cloud.put(path, data);
    };
    const provider: any = {
      atomicVersions: atomic, connected: true, options: [] as any[],
      getName: () => "Memory", getIcon: () => "icon", isAuthenticated: () => provider.connected,
      authenticate: async () => ({ accessToken: "t", expiresAt: 0, tokenType: "Bearer" }),
      refreshToken: async () => ({ accessToken: "t2", expiresAt: 0, tokenType: "Bearer" }),
      disconnect: async () => { provider.connected = false; },
      getQuota: async () => ({ used: 1, total: 2 }),
      async upload(path: string, data: any, options?: any) {
        const bytes = toBytes(data);
        path = await ask("PUT", path, bytes);
        options?.token?.throwIfCancelled();
        options?.onProgress?.(bytes.length / 2, bytes.length);
        options?.onProgress?.(bytes.length, bytes.length);
        store(path, bytes);
        return info(path);
      },
      async download(path: string, options?: any) {
        path = await ask("GET", path);
        if (!cloud.files.has(path)) throw new NotFoundError(path);
        const data = cloud.get(path).slice();
        options?.onProgress?.(data.length, data.length);
        return data.buffer;
      },
      async readVersioned(path: string) {
        const data = await provider.download(path);
        return { data, version: atomic ? `v${cloud.files.get(cleanRemotePath(path))!.version}` : await contentVersion(data) };
      },
      async writeVersioned(path: string, data: any, expected: string | null) {
        const bytes = toBytes(data);
        if (!atomic) {
          await checkUnchanged(path, expected, await readIfPresent(() => provider.readVersioned(path)));
          await provider.upload(path, bytes);
          return contentVersion(bytes);
        }
        path = await ask("PUT", path, bytes);
        const now = cloud.files.get(path);
        if ((now ? `v${now.version}` : null) !== expected) throw new ConflictError(path);
        store(path, bytes);
        return `v${cloud.files.get(path)!.version}`;
      },
      async delete(path: string) {
        path = await ask("DELETE", path);
        for (const p of [...cloud.files.keys()]) if (p === path || p.startsWith(`${path}/`)) cloud.files.delete(p);
        for (const p of [...cloud.dirs]) if (p === path || p.startsWith(`${path}/`)) cloud.dirs.delete(p);
      },
      async list(path: string) {
        path = await ask("LIST", path);
        if (!cloud.dirs.has(path)) throw new NotFoundError(path);
        return [...cloud.files.keys(), ...cloud.dirs]
          .filter(p => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/")).map(info);
      },
      async mkdir(path: string) { addDirs(await ask("MKDIR", path)); },
      async move(from: string, to: string) {
        from = await ask("MOVE", from);
        cloud.put(to, cloud.get(from));
        cloud.files.delete(from);
        return true;
      },
      async serverTime(path: string) { await ask("INFO", path); return 1766750000000; },
      async getFileInfo(path: string) { return info(await ask("INFO", path)); },
      async exists(path: string) { path = await ask("INFO", path); return cloud.files.has(path) || cloud.dirs.has(path); },
    };
    if (streams) {
      provider.uploadFile = async (path: string, local: string, options?: any) => {
        await provider.upload(path, disk.get(local)!, options);
      };
      provider.downloadFile = async (path: string, local: string, options?: any) => {
        disk.set(local, new Uint8Array(await provider.download(path, options)));
      };
    }
    return provider;
  }
}

/** Local files, with the parts of IOUtils that are used. */
export const disk = new Map<string, Uint8Array>();
/** The largest piece read or written at once. */
export const io = { largest: 0, failRemove: false };

export function useDisk(): void {
  disk.clear();
  io.largest = 0;
  const seen = (n: number) => { io.largest = Math.max(io.largest, n); };
  (globalThis as any).PathUtils = { tempDir: "/tmp", profileDir: "/profile", join: (...p: string[]) => p.join("/") };
  (globalThis as any).IOUtils = {
    // Only logins.json, of the profile in use.
    readJSON: async () => ({ logins: (globalThis as any).Services.logins.disk }),
    stat: async (p: string) => ({ size: disk.get(p)!.length }),
    read: async (p: string, { offset = 0, maxBytes }: any = {}) => {
      const data = disk.get(p)!.slice(offset, maxBytes ? offset + maxBytes : undefined);
      seen(data.length);
      return data;
    },
    write: async (p: string, data: Uint8Array, { mode = "overwrite" }: any = {}) => {
      seen(data.length);
      disk.set(p, mode === "append" ? new Uint8Array(Buffer.concat([disk.get(p)!, data])) : data.slice());
    },
    remove: async (p: string) => { disk.delete(p); },
  };
}

/** Another computer: its own preferences and password manager. */
export class Profile {
  prefs = new Map<string, any>();
  logins: any;

  constructor() {
    this.use();
    useLogins(10);
    this.logins = helpers.logins;
  }

  use(): this {
    (Zotero as any).Prefs = {
      get: (name: string) => this.prefs.get(name),
      set: (name: string, value: any) => { this.prefs.set(name, value); },
      clear: (name: string) => { this.prefs.delete(name); },
    };
    if (this.logins) (globalThis as any).Services.logins = this.logins;
    (globalThis as any).Services.obs = { addObserver() {}, removeObserver() {} };
    return this;
  }
}
