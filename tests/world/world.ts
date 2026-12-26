import { sealed } from "../unit/sealed-world";
import { createRequire } from "node:module";
import { vi } from "vitest";
import { oldVersion } from "./legacy";

/**
 * Several computers with Zotero and one cloud, in memory: a small Zotero that
 * keeps the rules sync depends on (unloaded objects, invalid fields, Trash,
 * children, notifier), a real SQLite database, and a cloud that can fail.
 * Every client loads its own copy of the add-on and has its own clock.
 */
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

export class Lost extends Error {}

// --- Cloud ---

class NotFound extends Error {}

export class Cloud {
  files = new Map<string, string>();
  versions = new Map<string, number>();
  dirs = new Set<string>();
  log: string[] = [];
  private counter = 0;

  put(path: string, data: string): void {
    this.files.set(path, data);
    this.versions.set(path, ++this.counter);
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) this.dirs.add(path.slice(0, at));
  }

  json(path: string): any {
    return JSON.parse(this.files.get(path)!);
  }

  names(dir: string): string[] {
    return [...this.files.keys()].filter(p => p.startsWith(`${dir}/`)).map(p => p.slice(dir.length + 1)).sort();
  }
}

const text = (data: any): string => typeof data === "string" ? data : new TextDecoder().decode(data);
const bytes = (data: string): ArrayBuffer => new TextEncoder().encode(data).buffer as ArrayBuffer;

// --- Zotero ---

const FIELDS: Record<string, string[]> = {
  journalArticle: ["title", "abstractNote", "date", "url", "extra", "volume"],
  book: ["title", "abstractNote", "date", "url", "extra", "publisher"],
  attachment: ["title", "url"],
  note: [],
  annotation: [],
};
const TYPES = Object.keys(FIELDS);
const FIELD_NAMES = [...new Set(Object.values(FIELDS).flat())];
const CREATORS = ["author", "editor"];
const LINK_MODES = ["imported_file", "imported_url", "linked_file", "linked_url"];

const emptyItem = () => ({
  itemTypeID: 0, fields: {} as Record<string, string>, creators: [] as any[], tags: [] as any[],
  collections: [] as number[], relations: {} as Record<string, string[]>, parentKey: "" as string | false, note: "", deleted: false,
  dateAdded: "", dateModified: "", linkMode: null as number | null, contentType: "", charset: "", path: "",
  ann: {} as Record<string, any>,
});

function machine(client: Client): any {
  const Z = () => client.zotero;

  class Base {
    id = 0;
    libraryID = 1;
    _key = "";
    _loaded = true;
    d: any;
    saved: any = null;
    get key() { return this._key; }
    set key(value: string) { this._key = value; this._loaded = false; }
    async loadPrimaryData() { this._loaded = true; }
    need() { if (!this._loaded) throw new Error("UnloadedDataException"); }
    /** Loaded together with its library, or by itself. */
    here = false;
    broken = false;
    async loadAllData() { if (this.broken) throw new Error("database disk image is malformed"); this.here = true; }
    /** As in Zotero: a list of objects can be had before their data is loaded. */
    data() {
      if (this.broken || this.id && !this.here && client.unloaded.has(this.libraryID)) {
        throw Object.assign(new Error(`data not loaded for ${this.key}`), { name: "UnloadedDataException" });
      }
      return this.d;
    }
    /** As in Zotero: the former value until the object is saved. */
    get deleted() { return !!this.saved?.deleted; }
    set deleted(value: boolean) { this.need(); this.d.deleted = !!value; }
    async reload() { if (this.saved) this.d = structuredClone(this.saved); }
  }

  class Item extends Base {
    d = emptyItem();
    constructor(type?: string) { super(); if (type) this.setType(TYPES.indexOf(type) + 1); }
    get itemTypeID() { return this.d.itemTypeID; }
    get itemType() { return TYPES[this.d.itemTypeID - 1]; }
    setType(id: number) {
      if (!TYPES[id - 1]) throw new Error("Invalid item type");
      this.d.itemTypeID = id;
      for (const name of Object.keys(this.d.fields)) if (!FIELDS[this.itemType].includes(name)) delete this.d.fields[name];
    }
    getField(name: string) { return this.data().fields[name] || ""; }
    setField(name: string, value: string) {
      this.need();
      if (!FIELDS[this.itemType]?.includes(name)) throw new Error(`Invalid field ${name}`);
      if (value === "") delete this.d.fields[name]; else this.d.fields[name] = String(value);
    }
    isAttachment() { return this.itemType === "attachment"; }
    isNote() { return this.itemType === "note"; }
    isAnnotation() { return this.itemType === "annotation"; }
    isRegularItem() { return !["attachment", "note", "annotation"].includes(this.itemType); }
    isFileAttachment() { return this.isAttachment() && this.d.linkMode !== 3; }
    getCreators() { return structuredClone(this.data().creators); }
    setCreators(list: any[]) {
      this.need();
      this.d.creators = list.map(c => {
        const creatorTypeID = c.creatorTypeID ?? CREATORS.indexOf(c.creatorType) + 1;
        if (!creatorTypeID) throw new Error("Invalid creator type");
        return { firstName: c.firstName || "", lastName: c.lastName || "", fieldMode: c.fieldMode || 0, creatorTypeID };
      });
    }
    getTags() { return structuredClone(this.data().tags); }
    setTags(tags: any[]) { this.need(); this.d.tags = tags.map(t => ({ tag: t.tag, ...(t.type ? { type: t.type } : {}) })); }
    getCollections() { return [...this.data().collections]; }
    setCollections(ids: number[]) {
      this.need();
      for (const id of ids) if (!client.collections.has(id)) throw new Error("ZoteroMissingObjectError");
      this.d.collections = [...ids].sort();
    }
    getRelations() { return structuredClone(this.data().relations); }
    setRelations(r: any) { this.need(); this.d.relations = structuredClone(r); }
    get parentKey() { return this.d.parentKey; }
    set parentKey(value: any) { this.need(); this.d.parentKey = value || false; }
    getNote() { return this.data().note; }
    setNote(value: string) { this.need(); this.d.note = value; }
    get dateAdded() { return this.d.dateAdded; }
    set dateAdded(value: string) { this.need(); this.d.dateAdded = value; }
    get dateModified() { return this.d.dateModified; }
    set dateModified(value: string) { this.need(); this.d.dateModified = value; }
    get attachmentLinkMode() { return this.d.linkMode; }
    set attachmentLinkMode(value: any) {
      const mode = typeof value === "string" ? LINK_MODES.indexOf(value) : value;
      if (!(mode >= 0)) throw new Error("Invalid link mode");
      this.d.linkMode = mode;
    }
    get attachmentContentType() { return this.d.contentType; }
    set attachmentContentType(value: string) { this.d.contentType = value; }
    get attachmentCharset() { return this.d.charset; }
    set attachmentCharset(value: string) { this.d.charset = value; }
    get attachmentPath() { return this.data().path; }
    set attachmentPath(value: string) { this.d.path = value; }
    get attachmentFilename() { return this.d.linkMode === 2 ? this.d.path.split("/").pop() : this.d.path.replace("storage:", ""); }
    set attachmentFilename(value: string) {
      if (this.d.linkMode > 1) throw new Error("Attachment filename can only be set for stored files");
      this.d.path = `storage:${value}`;
    }
    async getFilePathAsync() {
      if (!client.files || !this.d.path) return false;
      return this.d.linkMode === 2 ? this.d.path : `/data/storage/${this.key}/${this.attachmentFilename}`;
    }
    /** As in Zotero: what is not mentioned is cleared, except creators and tags. */
    fromJSON(json: any) {
      this.setType(TYPES.indexOf(json.itemType) + 1);
      const { itemType: _, creators, tags, relations, linkMode, filename, contentType, charset, path, note, parentItem, collections, deleted, ...rest } = json;
      if (creators) this.setCreators(creators);
      if (tags) this.setTags(tags);
      if (relations) this.setRelations(relations);
      if (linkMode) this.attachmentLinkMode = linkMode;
      if (filename) this.attachmentFilename = filename;
      if (contentType !== undefined) this.attachmentContentType = contentType;
      if (charset !== undefined) this.attachmentCharset = charset;
      if (path !== undefined) this.attachmentPath = path;
      const fields: Record<string, string> = {}; // others go to Extra
      for (const name of FIELDS[this.itemType]) if (rest[name]) fields[name] = String(rest[name]);
      this.d.fields = fields;
      if (collections || this.d.collections.length) this.setCollections(collections || []);
      if (!this.isRegularItem()) {
        this.parentKey = parentItem || false;
        if (!this.isAnnotation()) this.setNote(note ?? "");
      }
      if (deleted || this.deleted) this.deleted = !!deleted;
    }
    getDisplayTitle() { return this.d.fields.title || ""; }
    children(type: string) { return [...client.items.values()].filter(i => i.saved?.parentKey === this.key && i.libraryID === this.libraryID && i.itemType === type); }
    getNotes(trashed = false) { return this.children("note").filter(i => trashed || !i.deleted).map(i => i.id); }
    getAttachments(trashed = false) { return this.children("attachment").filter(i => trashed || !i.deleted).map(i => i.id); }
    getAnnotations(trashed = false) { return this.children("annotation").filter(i => trashed || !i.deleted); }
    async saveTx(options: any = {}) {
      client.alive();
      if (!this.d.itemTypeID) throw new Error("Item type must be set before saving");
      if (this.d.parentKey) {
        if (!client.item(this.d.parentKey as string, this.libraryID)) throw new Error(`Parent item ${this.d.parentKey} not found`);
        if (this.d.collections.length) throw new Error("Child items cannot be in collections");
      }
      if (this.isAttachment() && this.d.linkMode === null) throw new Error("Link mode must be set");
      const before = this.saved;
      const isNew = !this.id;
      const now = new Date(Date.now()).toISOString().slice(0, 19).replace("T", " ");
      if (isNew) {
        this.id = ++client.nextID;
        this._key ||= client.newKey();
        this.here = true;
        this.d.dateAdded ||= now;
        this.d.dateModified ||= now;
        client.items.set(this.id, this);
      } else if (!options.skipDateModifiedUpdate) this.d.dateModified = now;
      this.saved = structuredClone(this.d);
      client.touch("items", this.id);
      if (options.skipNotifier) return;
      await client.notify(isNew ? "add" : "modify", "item", [this.id], {});
      if (this.d.deleted && !before?.deleted) await client.notify("trash", "item", [this.id], {});
    }
    async eraseTx(options: any = {}) {
      client.alive();
      for (const child of [...client.items.values()]) if (child.saved?.parentKey === this.key && child !== this) await child.eraseTx(options);
      client.items.delete(this.id);
      client.erased.push(this.key);
      if (!options.skipNotifier) await client.notify("delete", "item", [this.id], { [this.id]: { libraryID: this.libraryID, key: this.key } });
    }
  }
  for (const name of ["Type", "Text", "Comment", "Color", "PageLabel", "SortIndex", "Position", "AuthorName", "IsExternal"]) {
    Object.defineProperty(Item.prototype, `annotation${name}`, {
      get() { return this.isAnnotation() ? this.d.ann[name] ?? "" : ""; },
      set(value) { if (!this.isAnnotation()) throw new Error("Not an annotation"); this.d.ann[name] = value; },
    });
  }

  class Collection extends Base {
    d: any = { name: "", parentKey: false, deleted: false };
    get name() { return this.data().name; }
    set name(value: string) { this.need(); this.d.name = value; }
    get parentKey() { return this.d.parentKey; }
    set parentKey(value: any) { this.need(); this.d.parentKey = value || false; }
    getDescendents(): Array<{ id: number }> {
      return [...client.collections.values()].filter(c => c.saved?.parentKey === this.key && c.libraryID === this.libraryID)
        .flatMap(c => [{ id: c.id }, ...c.getDescendents()]);
    }
    get parentID() { return client.collection(this.d.parentKey)?.id || false; }
    set parentID(id: any) { this.parentKey = id ? client.collections.get(id).key : false; }
    async saveTx(options: any = {}) {
      client.alive();
      if (!this.d.name) throw new Error("Collection name cannot be empty");
      for (let key = this.d.parentKey, n = 0; key; key = client.collection(key)?.d.parentKey) {
        if (key === this.key || ++n > 50) throw new Error("Cannot move collection into one of its own subcollections");
        if (!client.collection(key)) throw new Error("Parent collection not found");
      }
      const before = this.saved;
      const isNew = !this.id;
      if (isNew) {
        this.id = ++client.nextID;
        this._key ||= client.newKey();
        this.here = true;
        client.collections.set(this.id, this);
      }
      this.saved = structuredClone(this.d);
      client.touch("collections", this.id);
      client.zoteroDB.prepare(this.d.deleted ? "INSERT OR IGNORE INTO deletedCollections VALUES (?)"
        : "DELETE FROM deletedCollections WHERE collectionID = ?").run(this.id);
      if (this.d.deleted && !before?.deleted) {
        for (const { id } of this.getDescendents()) { // not reported, like in Zotero
          const sub = client.collections.get(id);
          sub.d.deleted = sub.saved.deleted = true;
          client.zoteroDB.prepare("INSERT OR IGNORE INTO deletedCollections VALUES (?)").run(id);
        }
      }
      if (options.skipNotifier) return;
      await client.notify(isNew ? "add" : "modify", "collection", [this.id], {});
      if (this.d.deleted && !before?.deleted) await client.notify("trash", "collection", [this.id], {});
    }
    async eraseTx(options: any = {}) {
      client.alive();
      for (const child of [...client.collections.values()]) if (child.saved?.parentKey === this.key) await child.eraseTx(options);
      client.collections.delete(this.id);
      client.erased.push(this.key);
      for (const item of client.items.values()) {
        item.d.collections = item.d.collections.filter((id: number) => id !== this.id);
        item.saved.collections = [...item.d.collections];
      }
      if (!options.skipNotifier) await client.notify("delete", "collection", [this.id], { [this.id]: { libraryID: this.libraryID, key: this.key } });
    }
  }

  for (const [table, id] of [["items", "itemID"], ["collections", "collectionID"]]) {
    client.zoteroDB.exec(`CREATE TABLE IF NOT EXISTS ${table} (${id} INTEGER PRIMARY KEY, clientDateModified TEXT)`);
  }
  client.zoteroDB.exec("CREATE TABLE IF NOT EXISTS deletedCollections (collectionID INTEGER PRIMARY KEY)");
  let transaction: Promise<unknown> = Promise.resolve();
  const database = (db: any) => ({
    async queryAsync(sql: string, params: any = []) {
      client.alive();
      await client.giveWay?.();
      const values = (Array.isArray(params) ? params : [params]).map((v: any) => typeof v === "boolean" ? Number(v) : v);
      const statement = db.prepare(sql);
      return /^\s*(SELECT|PRAGMA)/i.test(sql) ? statement.all(...values) : (statement.run(...values), undefined);
    },
    executeTransaction(body: () => Promise<any>) {
      const run = transaction.then(async () => {
        client.alive();
        db.exec("BEGIN");
        try {
          const result = await body();
          client.alive();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      });
      transaction = run.catch(() => {});
      return run;
    },
    async closeDatabase() {},
  });

  /** As in Zotero: an ID that exists but is not loaded is an error, not "no such object". */
  const cached = (object: any) => {
    if (object && !object.here && client.unloaded.has(object.libraryID)) {
      throw Object.assign(new Error(`${object.id} not yet loaded`), { name: "UnloadedDataException" });
    }
    return object || false;
  };
  const identity = (object: any) => object ? { libraryID: object.libraryID, key: object.key } : false;

  return {
    Item, Collection,
    version: "7.0.32",
    log: (text: string) => { client.output.push(text); }, debug() {},
    Prefs: { get: (name: string) => client.prefs.get(name), set: (name: string, value: any) => client.prefs.set(name, value), clear: (name: string) => client.prefs.delete(name) },
    DataDirectory: { dir: "/data" },
    DBConnection: class { constructor() { return database(client.syncDB) as any; } },
    DB: database(client.zoteroDB),
    Libraries: { userLibraryID: 1, get: (id: number) => ({ id, editable: !client.readOnly.has(id), 
      waitForDataLoad: async (type: string) => { await client.onLoad(id, type); if (type === "item") client.unloaded.delete(id); } }) },
    Groups: {
      getGroupIDFromLibraryID: (id: number) => { const g = client.groups.get(id); if (!g) throw new Error("no group"); return g; },
      getAll: () => [...client.groups].map(([libraryID, groupID]) => ({ libraryID, groupID, editable: !client.readOnly.has(libraryID) })),
      getLibraryIDFromGroupID: (group: number) => [...client.groups].find(([, g]) => g === group)?.[0] || false,
    },
    Items: {
      get: (id: number) => cached(client.items.get(id)),
      getLibraryAndKeyFromID: (id: number) => identity(client.items.get(id)),
      getByLibraryAndKey: (libraryID: number, key: string) => cached(client.item(key, libraryID)),
      getAll: async (libraryID: number, _top = false, trashed = false) =>
        [...client.items.values()].filter(i => i.libraryID === libraryID && (trashed || !i.deleted)),
    },
    Collections: {
      get: (id: number) => cached(client.collections.get(id)),
      getLibraryAndKeyFromID: (id: number) => identity(client.collections.get(id)),
      getByLibraryAndKey: (libraryID: number, key: string) => cached(client.collection(key, libraryID)),
      /** As in Zotero: without `recursive` only those at the top. */
      getByLibrary: (libraryID: number, recursive = false, trashed = false) =>
        [...client.collections.values()].filter(c => !client.unloaded.has(libraryID) && c.libraryID === libraryID && (trashed || !c.deleted) && (recursive || !c.parentKey)),
    },
    Searches: { get: () => false, getByLibraryAndKey: () => false, getByLibrary: () => [] },
    ItemTypes: { getName: (id: number) => TYPES[id - 1], getID: (name: string) => TYPES.indexOf(name) + 1 },
    ItemFields: {
      getItemTypeFields: (type: number) => FIELDS[TYPES[type - 1]].map(name => FIELD_NAMES.indexOf(name) + 1),
      getName: (id: number) => FIELD_NAMES[id - 1],
    },
    CreatorTypes: { getName: (id: number) => CREATORS[id - 1], getID: (name: string) => CREATORS.indexOf(name) + 1 },
    Attachments: {
      LINK_MODE_IMPORTED_FILE: 0, LINK_MODE_IMPORTED_URL: 1, LINK_MODE_LINKED_FILE: 2, LINK_MODE_LINKED_URL: 3,
      linkModeToName: (mode: number) => LINK_MODES[mode],
    },
    URI: {
      getLibraryURI: (id: number) => `http://zotero.org/users/local/${client.name}${id}`,
      getURIItemLibraryKey: (uri: string) => {
        const match = new RegExp(`^http://zotero.org/users/local/${client.name}(\\d+)/items/(\\w+)$`).exec(uri);
        return match ? { libraryID: Number(match[1]), key: match[2] } : false;
      },
    },
    DataObjectUtilities: { generateKey: () => client.newKey() },
    Notifier: {
      registerObserver: (observer: any, types: string[]) => { client.observers.push({ observer, types }); return "id"; },
      unregisterObserver: () => {},
    },
    getMainWindow: () => null,
    self: Z,
  };
}

// --- One computer ---

const realNow = Date.now.bind(Date);
/** WORLD_SOURCE=v0.1.11 runs the tests against that version, to see them fail there. */
const BEFORE = process.env.WORLD_SOURCE ? oldVersion(process.env.WORLD_SOURCE)! : "";

export const time = { now: 1_790_000_000_000, /** Everything happens in the same millisecond. */ still: false };
export const pass = (ms: number): void => { if (!time.still) time.now += ms; };
/** The clock the add-on of the running client sees. */
let current: Client | null = null;

export class Client {
  prefs = new Map<string, any>();
  syncDB = new DatabaseSync(":memory:");
  zoteroDB = new DatabaseSync(":memory:");
  items = new Map<number, any>();
  collections = new Map<number, any>();
  groups = new Map<number, number>();
  readOnly = new Set<number>();
  /** Libraries Zotero does not load when it starts: any but the selected one. */
  notLoaded: number[] = [];
  unloaded = new Set<number>();
  /** May throw or wait, as when the database is busy. */
  onLoad: (libraryID: number, type: string) => void | Promise<void> = () => {};
  observers: Array<{ observer: any; types: string[] }> = [];
  erased: string[] = [];
  /** What was written to the log of Zotero. */
  output: string[] = [];
  nextID = 0;
  skew = 0;
  zotero: any;
  /** The add-on's modules, loaded for this client alone. */
  app: any;
  /** Requests and queries until the power goes out. */
  crashIn = Infinity;
  /** Called before every request; may throw or change things. */
  onRequest: (method: string, path: string) => void | Promise<void> = () => {};
  /** Called after a request had its effect; may throw, as if the answer got lost. */
  onDone: (method: string, path: string) => void = () => {};
  hidden: (path: string) => boolean = () => false;
  requests = 0;
  private keys = 0;

  /** Attachments have their file (old versions put its path into changes). */
  files = false;

  /** `source`: directory of another version of the add-on, see legacy.ts. */
  constructor(readonly name: string, readonly cloud: Cloud, public source = BEFORE) {
    for (const name of ["syncStandaloneNotes", "syncChildNotes", "syncAnnotations"]) this.prefs.set(`extensions.zotcloud.${name}`, true);
    this.prefs.set("extensions.zotcloud.syncAttachments", false);
    this.prefs.set("extensions.zotcloud.syncDebounceMs", 2_000_000_000);
    this.prefs.set("extensions.zotcloud.deviceId", `dev-${name}`);
    this.prefs.set("extensions.zotcloud.deviceName", `Computer ${name}`);
  }

  newKey(): string {
    return `${this.name}${(++this.keys).toString(36).toUpperCase().padStart(7, "0")}`;
  }

  /** Set to let the event loop turn during a query, as in Zotero. */
  giveWay?: () => Promise<void>;

  item(key: string, libraryID = 1): any {
    for (const item of this.items.values()) if (item.key === key && item.libraryID === libraryID) return item;
    return null;
  }

  collection(key: string, libraryID = 1): any {
    for (const c of this.collections.values()) if (c.key === key && c.libraryID === libraryID) return c;
    return null;
  }

  touch(table: string, id: number): void {
    const now = new Date(Date.now()).toISOString().slice(0, 19).replace("T", " ");
    this.zoteroDB.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(id, now);
  }

  alive(): void {
    if (--this.crashIn < 0) throw new Lost("power off");
  }

  async notify(event: string, type: string, ids: any[], extra: any): Promise<void> {
    for (const { observer, types } of this.observers) if (types.includes(type)) await observer.notify(event, type, ids, extra);
  }

  use(): void {
    current = this;
    (globalThis as any).Zotero = this.zotero;
    Date.now = () => time.now + (current?.skew || 0);
  }

  /** (Re)start Zotero: memory is gone, the disk stays. */
  async start(): Promise<void> {
    this.crashIn = Infinity;
    this.observers = [];
    for (const object of [...this.items.values(), ...this.collections.values()]) {
      object.d = structuredClone(object.saved);
      object.here = false;
    }
    this.unloaded = new Set(this.notLoaded);
    this.zotero ||= machine(this);
    this.use();
    (globalThis as any).PathUtils = { join: (...parts: string[]) => parts.join("/"), filename: (p: string) => p.split("/").pop() };
    (globalThis as any).IOUtils = { write: async () => {}, exists: async () => false };
    vi.resetModules();
    this.app = await load(this);
  }

  async stop(): Promise<void> {
    this.use();
    await this.app.replica?.close();
  }

  provider(cloud = this.cloud): any {
    const self = this;
    const request = async <T>(method: string, path: string, action: () => T): Promise<T> => {
      self.requests++;
      self.alive();
      cloud.log.push(`${self.name} ${method} ${path}`);
      await self.onRequest(method, path);
      const result = action();
      self.onDone(method, path);
      return result;
    };
    const read = (path: string) => {
      const data = cloud.files.get(path);
      if (data === undefined) throw self.app.notFound(path);
      return data;
    };
    return {
      atomicVersions: true,
      getName: () => "Memory", isAuthenticated: () => true,
      download: (path: string) => request("GET", path, () => bytes(read(path))),
      readVersioned: (path: string) => request("GET", path, () => ({ data: bytes(read(path)), version: String(cloud.versions.get(path)) })),
      upload: (path: string, data: any) => request("PUT", path, () => { cloud.put(path, text(data)); return {}; }),
      writeVersioned: (path: string, data: any, expected: string | null) => request("PUT", path, () => {
        const version = cloud.files.has(path) ? String(cloud.versions.get(path)) : null;
        if (version !== expected) throw self.app.conflict(path);
        cloud.put(path, text(data));
        return String(cloud.versions.get(path));
      }),
      getFileInfo: (path: string) => request("INFO", path, () =>
        ({ name: path.split("/").pop()!, path, isDirectory: false, size: bytes(read(path)).byteLength, lastModified: "" })),
      copy: (from: string, to: string) => request("COPY", from, () => {
        if (cloud.files.has(to)) throw self.app.conflict(to);
        cloud.put(to, read(from));
        return true;
      }),
      move: (from: string, to: string) => request("MOVE", from, () => {
        cloud.put(to, read(from));
        cloud.files.delete(from);
        return true;
      }),
      mkdir: (path: string) => request("MKCOL", path, () => { cloud.dirs.add(path); }),
      exists: (path: string) => request("HEAD", path, () => cloud.files.has(path) || cloud.dirs.has(path)),
      delete: (path: string) => request("DELETE", path, () => {
        for (const file of [...cloud.files.keys()]) if (file === path || file.startsWith(`${path}/`)) cloud.files.delete(file);
        for (const dir of [...cloud.dirs]) if (dir === path || dir.startsWith(`${path}/`)) cloud.dirs.delete(dir);
      }),
      list: (path: string) => request("LIST", path, () => {
        if (!cloud.dirs.has(path)) throw self.app.notFound(path);
        const entries = new Map<string, any>();
        for (const full of [...cloud.dirs, ...cloud.files.keys()]) {
          if (!full.startsWith(`${path}/`) || self.hidden(full)) continue;
          const name = full.slice(path.length + 1).split("/")[0];
          const child = `${path}/${name}`;
          entries.set(name, { name, path: child, isDirectory: !cloud.files.has(child), size: 1, lastModified: "" });
        }
        return [...entries.values()];
      }),
    };
  }

  /** What the user sees, written without the add-on's own serializer. */
  view(): { items: Record<string, any>; collections: Record<string, any>; trash: string[] } {
    const items: Record<string, any> = {}, collections: Record<string, any> = {}, trash: string[] = [];
    for (const { key, saved: d } of this.items.values()) {
      if (d.deleted) { trash.push(key); continue; }
      items[key] = {
        type: TYPES[d.itemTypeID - 1], ...d.fields, note: d.note, parent: d.parentKey || "", ann: d.ann,
        creators: d.creators.map((c: any) => `${c.creatorTypeID}/${c.firstName}/${c.lastName}/${c.fieldMode}`),
        tags: d.tags.map((t: any) => `${t.tag}/${t.type || 0}`).sort(),
        collections: d.collections.map((id: number) => this.collections.get(id)).filter((c: any) => c && !c.saved.deleted).map((c: any) => c.key).sort(),
        relations: Object.values(d.relations).flat().map((u: any) => u.split("/").pop()).sort(),
      };
    }
    for (const { key, saved: d } of this.collections.values()) {
      if (d.deleted) trash.push(key);
      else collections[key] = { name: d.name, parent: d.parentKey || "" };
    }
    return { items: sorted(items), collections: sorted(collections), trash: trash.sort() };
  }
}

const sorted = (o: Record<string, any>) => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));

/** An old version, started like its hooks.ts does. */
async function loadOld(client: Client): Promise<any> {
  const core = `${client.source}/modules/core`;
  const [{ StateManager }, { ChangeTracker }, { SyncEngine }] = await Promise.all([
    import(/* @vite-ignore */ `${core}/state-manager.ts`), import(/* @vite-ignore */ `${core}/change-tracker.ts`),
    import(/* @vite-ignore */ `${core}/sync-engine.ts`),
  ]);
  const state = new StateManager();
  await state.init();
  const tracker = new ChangeTracker(state);
  const engine = new SyncEngine(state, tracker);
  tracker.register();
  const absent = (path: string) => new Error(`File not found: ${path}`);
  client.app = { state, engine, notFound: absent, conflict: absent };
  for (const config of SyncEngine.loadConnectionConfigs()) {
    engine.addProvider(config.key, client.provider(client.clouds?.[config.key]), config.cloudFolder);
  }
  return client.app;
}

async function load(client: Client): Promise<any> {
  if (client.source) return loadOld(client);
  const [{ StateManager }, { Replica }, { ChangeTracker }, { SyncEngine }, { NotFoundError, ConflictError }] = await Promise.all([
    import("../../src/modules/core/state-manager"), import("../../src/modules/core/replica"),
    import("../../src/modules/core/change-tracker"), import("../../src/modules/core/sync-engine"),
    import("../../src/modules/utils/errors"),
  ]);
  const { sharedForm } = await import("../../src/modules/core/conflict-resolver");
  const { transferMonitor } = await import("../../src/modules/core/transfer-monitor");
  const cloudPlan = await import("../../src/modules/core/cloud-plan");
  const { manifestRepair } = await import("../../src/modules/core/cloud-log");
  if (manifestRepair) manifestRepair.wait = 0;
  const state = new StateManager();
  await state.init();
  const replica = new Replica(state);
  const tracker = new ChangeTracker(replica);
  const engine = new SyncEngine(state, replica);
  tracker.register();
  const app = {
    state, replica, engine, transferMonitor, sharedForm, cloudPlan,
    notFound: (path: string) => new NotFoundError(path),
    conflict: (path: string) => new ConflictError(path),
  };
  client.app = app;
  for (const config of SyncEngine.loadConnectionConfigs()) {
    engine.addProvider(config.key, throughEncryption(client, client.provider(client.clouds?.[config.key]), config.key, config.cloudFolder), config.cloudFolder);
  }
  return app;
}

/** Old versions know no encryption: for them the provider stays as it is. */
const throughEncryption = (client: Client, provider: any, key: string, folder = "/ZotCloud") =>
  client.source ? provider : sealed(provider, folder, key, client.clouds?.[key] || client.cloud);

export interface Client { clouds?: Record<string, Cloud> }

export async function connect(client: Client, key = "webdav", cloud = client.cloud): Promise<void> {
  client.use();
  (client.clouds ||= {})[key] = cloud;
  client.app.engine.addProvider(key, throughEncryption(client, client.provider(cloud), key), "/ZotCloud");
  await client.app.engine.initialSyncForConnection(key);
}

/** One sync. Returns false when it failed. */
export async function sync(client: Client): Promise<boolean> {
  client.use();
  pass(1000);
  await client.app.engine.syncNow({ manual: true });
  return client.app.state.status !== "error";
}

export async function newItem(client: Client, type: string, set: (item: any) => void = () => {}): Promise<any> {
  client.use();
  pass(10);
  const item = new client.zotero.Item(type);
  set(item);
  await item.saveTx();
  return item;
}

export async function newCollection(client: Client, name: string, parentKey = ""): Promise<any> {
  client.use();
  pass(10);
  const collection = new client.zotero.Collection();
  collection.name = name;
  collection.parentKey = parentKey;
  await collection.saveTx();
  return collection;
}

export async function change(client: Client, object: any, set: (object: any) => void): Promise<void> {
  client.use();
  pass(10);
  set(object);
  await object.saveTx();
}

export function restoreClock(): void {
  Date.now = realNow;
  time.still = false;
}
