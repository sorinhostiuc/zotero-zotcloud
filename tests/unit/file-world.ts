import { createHash } from "node:crypto";
import { mode, sealed, testCrypto } from "./sealed-world";
import { vi } from "vitest";

/**
 * Whole clients (the real SyncEngine, real SQL in memory) around one cloud
 * that can fail at any request. Used by the tests of file transfers.
 */
const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite");

export const bytes = (text: string) => new TextEncoder().encode(text);
export const text = (data: Uint8Array) => new TextDecoder().decode(data);
export const sha = (data: Uint8Array | string) =>
  createHash("sha256").update(typeof data === "string" ? bytes(data) : data).digest("hex");

export const FOLDER = "/Z";
export const LIST = `${FOLDER}/attachments/_manifest.json`;

export type Request = { op: string; path: string; n: number };
/** Throw to fail the request before it happens; return a function to run (and throw) after it. */
export type Fault = (request: Request) => void | (() => void);

export class Cloud {
  files = new Map<string, { data: Uint8Array; version: number }>();
  dirs = new Set([FOLDER, ...["changelog", "attachments", "snapshots"].map(d => `${FOLDER}/${d}`)]);
  log: string[] = [];
  fault: Fault = () => {};
  /** The clock of the service; null if it does not tell. */
  time: () => number | null = () => Date.now();
  private count = 0;

  resetCount(): void { this.count = 0; this.log = []; }
  get requests(): number { return this.count; }

  async request<T>(op: string, path: string, body: () => T): Promise<T> {
    await Promise.resolve();
    this.log.push(`${op} ${path}`);
    const after = this.fault({ op, path, n: ++this.count });
    const result = body();
    if (after) after();
    return result;
  }

  put(path: string, data: Uint8Array | string): void {
    const bytesIn = typeof data === "string" ? bytes(data) : data.slice();
    this.files.set(path, { data: bytesIn, version: (this.files.get(path)?.version || 0) + 1 });
  }

  paths(part = ""): string[] {
    return [...this.files.keys()].filter(p => p.includes(part)).sort();
  }

  manifest(): any {
    return this.files.has(LIST) ? JSON.parse(text(this.files.get(LIST)!.data)) : { files: {} };
  }

  /** All contents in the cloud, by hash. */
  hashes(): Set<string> {
    return new Set([...this.files.values()].map(f => sha(f.data)));
  }
}

export interface Client {
  id: string;
  engine: any;
  monitor: any;
  db: any;
  store: any;
  disk: Map<string, { data: Uint8Array; mtime: number }>;
  items: Map<string, any>;
  prefs: Map<string, any>;
  modules: any;
  /** Make this the client whose Zotero the code sees. */
  use(): Client;
  add(key: string, content?: string, options?: Record<string, unknown>): any;
  edit(key: string, content: string): void;
  file(key: string): string | null;
  sync(options?: object): Promise<void>;
  uploads(): any[];
  downloads(): any[];
  /** The process is gone: no request and no write comes through any more. */
  kill(): void;
  /** Start again with the same disk and databases. */
  restart(): Promise<Client>;
}

const LINK_MODES = ["imported_file", "imported_url", "linked_file", "linked_url"];
let clock = 1000;

export async function createClient(cloud: Cloud, id: string, previous?: Client): Promise<Client> {
  vi.resetModules();
  const errors = await import("../../src/modules/utils/errors");
  const { SyncEngine } = await import("../../src/modules/core/sync-engine");
  const { StateManager } = await import("../../src/modules/core/state-manager");
  const { Replica } = await import("../../src/modules/core/replica");
  // The tests use short, readable keys.
  (await import("../../src/modules/core/entity")).OBJECT_KEY.pattern = /^\w+$/;
  const { transferMonitor: monitor } = await import("../../src/modules/core/transfer-monitor");
  const modules = {
    errors,
    fileState: await import("../../src/modules/core/file-state"),
    fileSync: await import("../../src/modules/core/file-sync"),
    journal: await import("../../src/modules/core/operation-journal"),
    store: await import("../../src/modules/core/store"),
  };

  const db = previous?.db || new DatabaseSync(":memory:");
  for (const table of ["items (itemID", "collections (collectionID"]) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} TEXT, clientDateModified TEXT)`);
  }
  db.exec("CREATE TABLE IF NOT EXISTS deletedCollections (collectionID TEXT)");
  const store = previous?.store || new DatabaseSync(":memory:");
  const disk = previous?.disk || new Map();
  const items = previous?.items || new Map();
  const prefs = previous?.prefs || new Map<string, any>([
    ["extensions.zotcloud.deviceId", id],
    ["extensions.zotcloud.syncAttachments", true],
  ]);
  let dead = false;
  const alive = () => { if (dead) throw new Error("process killed"); };

  const connection = (database: any) => {
    const run = (sql: string, params: any[] = []) => {
      alive();
      const list = Array.isArray(params) ? params : [params];
      const statement = database.prepare(sql);
      return /^\s*(SELECT|PRAGMA)/i.test(sql) ? statement.all(...list) : (statement.run(...list), []);
    };
    let depth = 0;
    return {
      queryAsync: async (sql: string, params?: any[]) => run(sql, params),
      executeTransaction: async (body: () => Promise<unknown>) => {
        if (depth++ === 0) run("BEGIN");
        try {
          const result = await body();
          if (--depth === 0) run("COMMIT");
          return result;
        } catch (err) {
          if (--depth === 0 && database.isTransaction) database.exec("ROLLBACK");
          throw err;
        }
      },
      closeDatabase: async () => {},
    };
  };
  const mainDB = connection(db);
  const storeDB = connection(store);

  const pathOf = (item: any) => item.linkedPath || `/data/storage/${item.key}/${item.attachmentFilename}`;
  const makeItem = (key: string) => {
    const item: any = {
      key, id: key, libraryID: 1, itemTypeID: 1, deleted: false,
      isAttachment: () => item.attachment !== false, isNote: () => false,
      getField: (name: string) => name === "title" ? key : "", getDisplayTitle: () => key,
      getCreators: () => [], getTags: () => [], getCollections: () => [],
      setCollections() {}, setTags() {}, setRelations() {}, getNote: () => "", setNote() {}, setField() {},
      attachmentContentType: "application/pdf", attachmentFilename: `${key}.pdf`,
      getFilePathAsync: async () => disk.has(pathOf(item)) ? pathOf(item) : false,
      loadPrimaryData: async () => {},
      fromJSON(json: any) { if (json.filename) item.attachmentFilename = json.filename; },
      saveTx: async () => { alive(); items.set(item.key, item); },
      eraseTx: async () => { alive(); items.delete(item.key); },
    };
    let linkMode = 0;
    Object.defineProperty(item, "attachmentLinkMode", {
      get: () => linkMode,
      set: (value: number | string) => { linkMode = typeof value === "number" ? value : LINK_MODES.indexOf(value); },
    });
    Object.defineProperty(item, "attachmentPath", {
      get: () => item.linkedPath || `storage:${item.attachmentFilename}`,
      set: (value: string) => { item.attachmentFilename = value.replace(/^storage:/, ""); },
    });
    return item;
  };

  const under = (directory: string) => [...disk.keys()].filter(p => p.startsWith(`${directory}/`));
  const zotero: any = {
    Prefs: { get: (k: string) => prefs.get(k), set: (k: string, v: any) => { alive(); prefs.set(k, v); }, clear: (k: string) => { alive(); prefs.delete(k); } },
    debug() {}, logError() {}, version: "10.0", isWin: false,
    Libraries: { userLibraryID: 1 },
    DataDirectory: { dir: "/data" },
    Attachments: {
      LINK_MODE_IMPORTED_FILE: 0, LINK_MODE_IMPORTED_URL: 1, LINK_MODE_LINKED_FILE: 2, LINK_MODE_LINKED_URL: 3,
      linkModeToName: (mode: number) => LINK_MODES[mode],
      importFromFile: async ({ file, title }: any) => {
        const item = makeItem(`N${items.size}`);
        item.attachmentFilename = file.split("/").pop();
        item.title = title;
        items.set(item.key, item);
        disk.set(pathOf(item), disk.get(file)!);
        return item;
      },
    },
    Items: {
      getAll: async () => [...items.values()].filter(i => !i.deleted),
      get: (id: string) => items.get(id) || false,
      getLibraryAndKeyFromID: (id: string) => items.has(id) ? { libraryID: items.get(id).libraryID, key: items.get(id).key } : false,
      getByLibraryAndKey: (_: number, key: string) => items.get(key) || false,
    },
    Collections: { getByLibrary: () => [], get: () => null, getLibraryAndKeyFromID: () => false, getByLibraryAndKey: () => false },
    ItemTypes: { getName: () => "attachment", getID: () => 1 },
    ItemFields: { getItemTypeFields: () => [], getName: () => "" },
    CreatorTypes: { getName: () => "author" },
    Item: function () { return makeItem(""); },
    DB: mainDB,
    DBConnection: function () { return storeDB; },
    addShutdownListener() {},
  };
  const io: any = {
    exists: async (p: string) => disk.has(p) || under(p).length > 0,
    read: async (p: string, o: any = {}) => {
      if (!disk.has(p)) throw new Error(`NotFoundError: ${p}`);
      const start = o.offset || 0;
      return disk.get(p)!.data.slice(start, o.maxBytes ? start + o.maxBytes : undefined);
    },
    computeHexDigest: async (p: string) => sha(disk.get(p)!.data),
    stat: async (p: string) => disk.has(p)
      ? { size: disk.get(p)!.data.length, lastModified: disk.get(p)!.mtime, type: "regular" }
      : { type: "directory" },
    makeDirectory: async () => { alive(); },
    getChildren: async (p: string) => [...new Set(under(p).map(f => `${p}/${f.slice(p.length + 1).split("/")[0]}`))],
    write: async (p: string, data: Uint8Array) => { alive(); disk.set(p, { data: data.slice(), mtime: ++clock }); },
    move: async (from: string, to: string, o: any = {}) => {
      alive();
      if (o.noOverwrite && disk.has(to)) throw new Error("exists");
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    },
    remove: async (p: string) => { alive(); for (const f of [p, ...under(p)]) disk.delete(f); },
  };
  const paths = {
    join: (...parts: string[]) => parts.join("/"),
    parent: (p: string) => p.slice(0, p.lastIndexOf("/")),
    filename: (p: string) => p.slice(p.lastIndexOf("/") + 1),
    tempDir: "/tmp",
  };

  const ask = <T>(op: string, path: string, body: () => T) => {
    alive();
    return cloud.request(op, path, () => { alive(); return body(); });
  };
  const missing = (path: string) => new errors.NotFoundError(path);
  const toBytes = (data: any) => typeof data === "string" ? bytes(data) : new Uint8Array(data);
  const info = (p: string) => ({
    name: p.split("/").pop(), path: p, size: cloud.files.get(p)!.data.length, lastModified: "",
    isDirectory: false, etag: String(cloud.files.get(p)!.version),
  });
  const provider: any = {
    getName: () => "memory", atomicVersions: true,
    isAuthenticated: () => true,
    download: (p: string) => ask("GET", p, () => {
      if (!cloud.files.has(p)) throw missing(p);
      return cloud.files.get(p)!.data.slice().buffer;
    }),
    readVersioned: (p: string) => ask("GET", p, () => {
      if (!cloud.files.has(p)) throw missing(p);
      const { data, version } = cloud.files.get(p)!;
      return { data: data.slice().buffer, version: String(version) };
    }),
    writeVersioned: (p: string, data: any, expected: string | null) => ask("PUT", p, () => {
      const current = cloud.files.get(p);
      if ((current ? String(current.version) : null) !== expected) throw new errors.ConflictError(p);
      cloud.put(p, toBytes(data));
      return String(cloud.files.get(p)!.version);
    }),
    upload: (p: string, data: any) => ask("PUT", p, () => { cloud.put(p, toBytes(data)); return info(p); }),
    getFileInfo: (p: string) => ask("INFO", p, () => {
      if (!cloud.files.has(p)) throw missing(p);
      return info(p);
    }),
    serverTime: (p: string) => ask("INFO", p, () => cloud.time()),
    delete: (p: string) => ask("DELETE", p, () => { cloud.files.delete(p); }),
    copy: (from: string, to: string) => ask("COPY", from, () => {
      if (!cloud.files.has(from)) throw missing(from);
      if (cloud.files.has(to)) throw new errors.ConflictError(to);
      cloud.put(to, cloud.files.get(from)!.data);
      return true;
    }),
    mkdir: (p: string) => ask("MKDIR", p, () => { cloud.dirs.add(p); }),
    list: (p: string) => ask("LIST", p, () => {
      const entries = new Map<string, any>();
      for (const file of cloud.files.keys()) {
        if (!file.startsWith(`${p}/`)) continue;
        const [name, ...rest] = file.slice(p.length + 1).split("/");
        entries.set(name, rest.length
          ? { name, path: `${p}/${name}`, size: 0, lastModified: "", isDirectory: true } : info(`${p}/${name}`));
      }
      for (const dir of cloud.dirs) {
        const name = dir.slice(p.length + 1);
        if (dir.startsWith(`${p}/`) && !name.includes("/")) {
          entries.set(name, { name, path: dir, size: 0, lastModified: "", isDirectory: true });
        }
      }
      if (!entries.size && !cloud.dirs.has(p)) throw missing(p);
      return [...entries.values()];
    }),
  };

  const client: Client = {
    id, monitor, db, store, disk, items, prefs, modules, engine: null,
    use() {
      const l10n = (Zotero as any).ZotCloud;
      Object.assign(Zotero as any, zotero, l10n ? { ZotCloud: l10n } : {});
      (globalThis as any).IOUtils = io;
      (globalThis as any).PathUtils = paths;
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: {
        randomUUID: () => createHash("sha1").update(String(++clock)).digest("hex").replace(/^(.{8})/, "$1-"),
        ...(mode.encrypted ? { getRandomValues: testCrypto().getRandomValues } : {}),
        subtle: mode.encrypted ? testCrypto().subtle : { digest: async (_: any, data: Uint8Array) =>
          Uint8Array.from(createHash("sha256").update(data).digest()).buffer },
      } });
      return client;
    },
    add(key, content, options = {}) {
      const item = makeItem(key);
      Object.assign(item, options);
      items.set(key, item);
      if (content !== undefined) disk.set(pathOf(item), { data: bytes(content), mtime: ++clock });
      return item;
    },
    edit(key, content) {
      disk.set(pathOf(items.get(key)), { data: bytes(content), mtime: ++clock });
    },
    file(key) {
      const found = disk.get(pathOf(items.get(key)));
      return found ? text(found.data) : null;
    },
    async sync(options = { manual: true }) {
      client.use();
      await client.engine.syncNow(options);
    },
    uploads: () => store.prepare("SELECT * FROM pendingUploads").all(),
    downloads: () => {
      try { return db.prepare("SELECT * FROM zotcloudPendingDownloads").all(); } catch { return []; }
    },
    kill() {
      dead = true;
      for (const database of [db, store]) if (database.isTransaction) database.exec("ROLLBACK");
    },
    async restart() {
      client.kill();
      return createClient(cloud, id, client);
    },
  };
  client.use();
  const state = new StateManager();
  await state.init();
  client.engine = new SyncEngine(state, new Replica(state));
  client.engine.state = state;
  client.engine.addProvider("webdav", sealed(provider, FOLDER, "webdav", cloud), FOLDER);
  return client;
}

/** Zotero reports a change to this item. */
export async function changed(client: Client, key: string): Promise<void> {
  client.use();
  const { replica } = client.engine;
  if (client.items.has(key)) await replica.captureChanges("item", [key]);
  else await replica.captureErased([{ type: "item", libraryID: 1, key }]);
}

/** Let the clock run `offset` ms ahead of the real one; 0 puts it back. */
const RealDate = Date;
export function setClockOffset(offset: number): void {
  globalThis.Date = offset === 0 ? RealDate : class extends RealDate {
    constructor(...args: any[]) { super(...(args.length ? args : [RealDate.now() + offset]) as [any]); }
    static now() { return RealDate.now() + offset; }
  } as any;
}
