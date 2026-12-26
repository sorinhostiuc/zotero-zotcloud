import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, Cloud, connect, Lost, restoreClock, sync, pass, time } from "../world/world";
import { OLD_VERSIONS, oldVersion } from "../world/legacy";

/**
 * Random work on several computers, with everything that goes wrong in between:
 * offline periods, wrong clocks, requests that fail before or after they took
 * effect, power cuts, listings that lag behind, files delivered again, and
 * edits made while remote data is being applied. Then: all computers agree,
 * and every value anybody entered is still somewhere, unless a person who saw
 * it replaced it.
 */

// CONVERGENCE_SEEDS=2000 npx vitest run convergence
const SEEDS = Number(process.env.CONVERGENCE_SEEDS) || 40;
const FIRST = Number(process.env.CONVERGENCE_FIRST) || 1;

export function random(seed: number): () => number {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TEXT_FIELDS = ["title", "date", "extra", "abstractNote"];

export class Run {
  rand: () => number;
  cloud = new Cloud();
  clients: Client[] = [];
  connected = new Set<Client>();
  /** Every value entered, and those a user replaced or removed knowingly. */
  entered = new Map<string, string>();
  replaced = new Set<string>();
  history: string[] = [];
  /** One more computer, with an old version. What it loses itself cannot be helped. */
  old: Client | null = null;
  private value = 0;
  private acting: Client | null = null;
  private userErased = new Set<string>();

  /** `loses`: zotcloud.sqlite disappears now and then (G-16). `breaks`: some objects cannot be read for a while (G-21). */
  constructor(readonly seed: number, readonly size: number, readonly oldTag?: string, readonly loses = false, readonly breaks = false) {
    this.rand = random(seed);
  }

  chance = (p: number) => this.rand() < p;
  int = (n: number) => Math.floor(this.rand() * n);
  pick = <T>(list: T[]): T | undefined => list[this.int(list.length)];

  enter(what: string): string {
    const value = `v${++this.value}`;
    if (this.acting !== this.old || !this.old) this.entered.set(value, what);
    return value;
  }

  /** A newer edit of the same field on the old computer, whatever it had there. */
  replacedByOld(key: string, read: (object: any) => any): void {
    if (this.acting !== this.old) return;
    for (const client of this.clients) {
      const object = client.item(key) || client.collection(key);
      if (object) this.replace(read(object.saved));
    }
  }

  replace(...values: any[]): void {
    for (const value of values) if (/^v\d+$/.test(value)) this.replaced.add(value);
  }

  valuesOf(d: any): string[] {
    return [...Object.values(d.fields || {}), d.note, d.name, ...(d.tags || []).map((t: any) => t.tag),
      ...(d.creators || []).map((c: any) => c.lastName), d.ann?.Comment] as string[];
  }

  /** One thing the user of `client` does. */
  async act(client: Client): Promise<void> {
    const before = new Set(this.entered.keys());
    try {
      await this.work(client);
    } catch (err) {
      // The power went out before Zotero had saved it.
      const saved = new Set([...client.items.values(), ...client.collections.values()].flatMap(o => o.saved ? this.valuesOf(o.saved) : []));
      for (const value of [...this.entered.keys()]) if (!before.has(value) && !saved.has(value)) this.entered.delete(value);
      throw err;
    }
  }

  /** The user still sees and edits an object that ZotCloud cannot read. */
  private async work(client: Client): Promise<void> {
    const broken = this.broken(client);
    for (const object of broken) object.broken = false;
    const working = this.edits(client);
    for (const object of broken) object.broken = true;
    await working.catch((err) => { if (err?.name !== "UnloadedDataException") throw err; }); // read again by say()
  }

  private broken = (client: Client): any[] => [...client.items.values(), ...client.collections.values()].filter(o => o.broken);

  private async edits(client: Client): Promise<void> {
    client.use();
    client.unloaded.clear(); // the user looks at My Library
    this.acting = client;
    pass(this.int(5000));
    const Z = client.zotero;
    const items = [...client.items.values()];
    const live = items.filter(i => !i.deleted);
    const regular = live.filter(i => i.isRegularItem());
    const collections = [...client.collections.values()].filter(c => !c.deleted);
    const item = this.pick(live);
    const say = (text: string) => this.history.push(`${client.name}: ${text}`);
    const action = this.int(13);

    if (action === 0 || !regular.length) {
      const created = new Z.Item(this.chance(0.5) ? "book" : "journalArticle");
      created.setField("title", this.enter("title"));
      const collection = this.pick(collections);
      if (collection && this.chance(0.5)) created.setCollections([collection.id]);
      await created.saveTx();
      say(`new ${created.key} ${created.getField("title")}`);
    } else if (action === 1) {
      const parent = this.pick(regular)!;
      const note = new Z.Item("note");
      note.parentKey = parent.key;
      note.setNote(this.enter("note"));
      await note.saveTx();
      say(`note ${note.key} ${note.getNote()} under ${parent.key}`);
    } else if (action === 2) {
      const collection = new Z.Collection();
      collection.name = this.enter("collection");
      const parent = this.pick(collections);
      if (parent && this.chance(0.4)) collection.parentKey = parent.key;
      await collection.saveTx();
      say(`collection ${collection.key}`);
    } else if (action === 3) {
      const collection = this.pick(collections);
      if (!collection) return;
      if (this.chance(0.5)) {
        this.replace(collection.name);
        this.replacedByOld(collection.key, d => d.name);
        collection.name = this.enter("collection name");
      } else {
        const parent = this.pick(collections)!;
        for (let at = parent; at; at = client.collection(at.parentKey)) if (at === collection) return;
        collection.parentKey = parent.key;
      }
      await collection.saveTx();
      say(`collection ${collection.key} is ${collection.name} in ${collection.parentKey}`);
    } else if (action === 4) {
      const target = this.pick(regular)!;
      if (this.chance(0.6)) target.setTags([...target.getTags(), { tag: this.enter("tag") }]);
      else {
        const gone = this.pick(target.getTags() as any[]);
        if (!gone) return;
        this.replace(gone.tag);
        target.setTags(target.getTags().filter((t: any) => t.tag !== gone.tag));
      }
      await target.saveTx();
      say(`tags of ${target.key}: ${target.getTags().map((t: any) => t.tag)}`);
    } else if (action === 5) {
      const target = this.pick(regular)!;
      target.setCollections(collections.filter(() => this.chance(0.4)).map(c => c.id));
      await target.saveTx();
      say(`collections of ${target.key}: ${target.getCollections()}`);
    } else if (action === 6) {
      const target = this.pick(regular)!;
      this.replace(...target.getCreators().map((c: any) => c.lastName));
      this.replacedByOld(target.key, d => d.creators[0]?.lastName);
      target.setCreators(this.chance(0.2) ? [] : [{ lastName: this.enter("creator"), fieldMode: this.int(2), creatorType: "author" }]);
      await target.saveTx();
      say(`creators of ${target.key}`);
    } else if (action === 7 && this.chance(0.7)) {
      item.deleted = true;
      await item.saveTx();
      say(`trash ${item.key}`);
    } else if (action === 8) {
      const target = this.pick(items.filter(i => i.deleted));
      if (!target) return;
      if (this.chance(0.7)) {
        target.deleted = false;
        await target.saveTx();
        say(`restore ${target.key}`);
      } else {
        for (const one of [target, ...items.filter(i => i.parentKey === target.key)]) this.replace(...this.valuesOf(one.d));
        say(`erase ${target.key}`);
        for (const one of items) if (one === target || one.parentKey === target.key) this.userErased.add(`${client.name} ${one.key}`);
        await target.eraseTx();
      }
    } else if (action === 9 && this.chance(0.5)) {
      const target = this.pick(collections);
      if (!target) return;
      target.deleted = true;
      await target.saveTx();
      say(`trash collection ${target.key}`);
    } else if (item.isNote()) {
      this.replace(item.getNote());
      this.replacedByOld(item.key, d => d.note);
      item.setNote(this.enter("note"));
      await item.saveTx();
      say(`note ${item.key} = ${item.getNote()}`);
    } else {
      const field = this.pick(TEXT_FIELDS)!;
      this.replace(item.getField(field));
      this.replacedByOld(item.key, d => d.fields[field]);
      item.setField(field, this.chance(0.1) ? "" : this.enter(field));
      await item.saveTx();
      say(`${item.key}.${field} = ${item.getField(field)}`);
    }
  }

  /** Run something that can be cut off at any moment. */
  async risky(client: Client, action: () => Promise<unknown>): Promise<void> {
    const calm = this.chance(0.4);
    const kind = this.int(4);
    const meanwhile: Promise<unknown>[] = [];
    if (!calm) {
      if (kind === 0) client.onRequest = () => { if (this.chance(0.1)) throw new Error("503"); };
      if (kind === 1) client.onDone = () => { if (this.chance(0.1)) throw new Error("connection reset"); };
      if (kind === 2) client.crashIn = this.int(400);
      if (kind === 3) client.hidden = path => /changelog\/|snapshots\//.test(path) && path.endsWith(".json") && this.chance(0.3);
    }
    if (this.chance(0.3)) {
      const before = client.onRequest;
      client.onRequest = async (method, path) => {
        // Not awaited: the user does not wait for the sync.
        if (this.chance(0.1)) meanwhile.push(this.act(client).catch(() => {}));
        await before(method, path);
      };
    }
    try {
      await action();
    } catch (err) {
      if (client !== this.old && !(err instanceof Lost) && !/503|reset|power off/.test(String(err))) throw err;
    }
    await Promise.all(meanwhile);
    client.onRequest = () => {};
    client.onDone = () => {};
    client.hidden = () => false;
    if (client.crashIn < 0 || kind === 2) {
      this.history.push(`${client.name}: power cut`);
      await client.start();
    }
  }

  async step(): Promise<void> {
    const client = this.pick(this.old ? [...this.clients, this.old] : this.clients)!;
    client.use();
    // Which library is selected when it is started again.
    if (client !== this.old) client.notLoaded = this.chance(0.5) ? [1] : [];
    // Now and then, several files are written within one millisecond.
    if (this.chance(time.still ? 0.2 : 0.05)) time.still = !time.still;
    if (this.breaks && client !== this.old && this.chance(0.3)) {
      const object: any = this.pick([...client.items.values(), ...client.collections.values()]);
      if (object) object.broken = !object.broken;
      if (object) this.history.push(`${client.name}: ${object.key} ${object.broken ? "cannot" : "can"} be read`);
    }
    const dice = this.rand();
    if (dice < 0.62) return this.act(client);
    if (dice < 0.95) {
      this.history.push(`${client.name}: sync`);
      if (this.connected.has(client)) return this.risky(client, () => sync(client));
      this.connected.add(client);
      return this.risky(client, () => connect(client));
    }
    if (dice < 0.98) {
      if (this.loses && client !== this.old && this.chance(0.5)) {
        // Versions that were kept only there, as the other side of a conflict, go with it.
        const kept = [...await this.conflicts(client), ...await this.conflicts(client, true)];
        this.replace(...JSON.stringify(kept.map(c => [c.localVersion, c.remoteVersion, c.fields])).match(/v\d+/g) || []);
        this.history.push(`${client.name}: database lost`);
        await client.stop();
        client.syncDB = new (client.syncDB.constructor as any)(":memory:");
      } else await client.stop();
      return client.start();
    }
    // The same files come again.
    try {
      for (const { rowid } of client.syncDB.prepare("SELECT rowid FROM applied ORDER BY rowid").all() as any[]) {
        if (this.chance(0.5)) client.syncDB.prepare("DELETE FROM applied WHERE rowid = ?").run(rowid);
      }
    } catch { /* no table yet */ }
  }

  async settle(): Promise<void> {
    time.still = false;
    // Everything else goes on before they can be read again.
    for (const client of this.clients) {
      if (!this.broken(client).length) continue;
      if (this.connected.has(client)) expect(await sync(client), `${client.name} with unreadable objects`).toBe(true);
      for (const object of this.broken(client)) object.broken = false;
    }
    for (let round = 0; round < 12; round++) {
      const from = this.cloud.log.length;
      if (this.old) await (this.connected.has(this.old) ? sync(this.old) : connect(this.old)).catch(() => {});
      for (const client of this.clients) {
        if (!this.connected.has(client)) {
          this.connected.add(client);
          await connect(client);
        }
        expect(await sync(client), `${client.name}: ${JSON.stringify(client.app.transferMonitor.getState().notices)}`).toBe(true);
      }
      // An old computer that cannot go on sends the same again and again.
      if (!this.cloud.log.slice(from).some(line => /^[^O] PUT /.test(line))) return;
    }
    const files = this.cloud.log.filter(line => / PUT /.test(line)).slice(-6).join("\n");
    throw new Error(`The computers never stop sending changes to each other\n${files}\n` +
      `${this.old?.prefs.get("extensions.zotcloud._applyErrorsSample") || ""}`);
  }

  async conflicts(client: Client, resolved = false): Promise<any[]> {
    client.use();
    await client.app.replica.init();
    return client.app.replica.store.conflicts(resolved ? "resolved" : "open");
  }

  /** Equal, except for values that are listed as conflicts on every computer. */
  async compare(): Promise<void> {
    const [first, ...others] = this.clients;
    const fieldsOf = async (client: Client) => Object.fromEntries(
      (await this.conflicts(client)).map(c => [c.entity, c.fields.map((f: any) => f.name).sort()]).sort());
    const open = await fieldsOf(first);
    for (const client of others) expect(await fieldsOf(client)).toEqual(open);
    const disputed = new Set(Object.keys(open).map(id => id.split("/")[2]));
    const reduced = async (client: Client) => {
      const { items, collections } = client.view();
      // Moved into one that is in the Trash here: it stays where it is until
      // that one is restored. What was recorded must be the same everywhere.
      const recorded = new Map<string, string>();
      for (const key of Object.keys(collections)) {
        recorded.set(key, (await client.app.replica.store.get(`u/collection/${key}`))?.f.parentKey || "");
      }
      const absent = (key: string) => !!recorded.get(key) && !collections[recorded.get(key)!];
      // A collection whose parent is not there is shown at the top; an item is not shown.
      const skip = (key: string, map: Record<string, any>, alone = false): boolean =>
        disputed.has(key) || (!alone && !!map[key]?.parent && (!map[map[key].parent] || skip(map[key].parent, map)));
      return {
        items: Object.fromEntries(Object.entries(items).filter(([key]) => !skip(key, items))
          .map(([key, i]) => [key, { ...i, collections: i.collections.filter((c: string) => !disputed.has(c) && collections[c]) }])),
        collections: Object.fromEntries(Object.entries(collections).filter(([key]) => !skip(key, collections, true))
          .map(([key, c]) => [key, { ...c, recorded: disputed.has(recorded.get(key)!) ? "" : recorded.get(key),
            parent: collections[c.parent] && !disputed.has(c.parent) && !absent(key) ? c.parent : "" }])),
      };
    };
    for (const client of others) expect(await reduced(client)).toEqual(await reduced(first));
  }

  /** Entities whose versions differ between computers, for the error message. */
  async differences(): Promise<string> {
    const states: Array<Map<string, any>> = [];
    for (const client of this.clients) {
      client.use();
      const store = client.app.replica.store;
      states.push(await store.getMany(await store.allIds()));
    }
    const lines: string[] = [];
    for (const id of new Set(states.flatMap(map => [...map.keys()]))) {
      const { sharedForm } = this.clients[0].app;
      const forms = states.map(map => JSON.stringify(map.get(id)));
      if (process.env.CONVERGENCE_KEY && id.endsWith(process.env.CONVERGENCE_KEY)) {
        for (const c of this.clients) lines.push(`${c.name} library ${JSON.stringify((c.items.get(id) ?? [...c.items.values(), ...c.collections.values()].find(o => id.endsWith(o.key)) as any)?.saved)}`);
        lines.push(id, ...forms);
      } else if (new Set(states.map(map => map.has(id) && sharedForm(map.get(id)))).size > 1) lines.push(id, ...forms.map((form, i) => `  ${this.clients[i].name} ${form}`));
    }
    return lines.join("\n");
  }

  async nothingLost(): Promise<void> {
    const present = new Set<string>();
    for (const client of this.clients) {
      for (const object of [...client.items.values(), ...client.collections.values()]) {
        for (const value of this.valuesOf(object.saved)) present.add(value);
      }
      for (const conflict of [...await this.conflicts(client), ...await this.conflicts(client, true)]) {
        for (const value of JSON.stringify([conflict.localVersion, conflict.remoteVersion, conflict.fields]).match(/v\d+/g) || []) present.add(value);
      }
    }
    const lost = [...this.entered].filter(([value]) => !present.has(value) && !this.replaced.has(value));
    expect(lost).toEqual([]);
    // A cleanup of files must never take an item that lives somewhere for a gone one.
    for (const client of this.clients) {
      client.use();
      const files = [...this.cloud.files.keys()].filter(path => /\/(changelog|snapshots)\//.test(path)).map(path => ({ path, size: 1 }));
      const { items } = await new client.app.cloudPlan.CloudItems(client.app.engine.getConnection("webdav").provider).refresh(files);
      for (const item of client.items.values()) {
        if (!item.saved.deleted) expect(items.get(item.key)?.exists, `${client.name} ${item.key} is known`).toBe(true);
      }
    }
    const erased = this.clients.flatMap(client => client.erased.map(key => `${client.name} ${key}`));
    expect(erased.filter(key => !this.userErased.has(key)), "erased by the add-on").toEqual([]);
  }

  async go(): Promise<void> {
    for (let i = 0; i < this.size; i++) {
      const client = new Client("ABC"[i], this.cloud);
      client.skew = this.pick([0, 0, 3600_000, -86400_000, 90 * 86400_000])!;
      await client.start();
      this.clients.push(client);
    }
    if (this.oldTag) {
      this.old = new Client("O", this.cloud, oldVersion(this.oldTag)!);
      this.old.files = true;
      await this.old.start();
    }
    for (let i = 0; i < 70; i++) await this.step();
    await this.settle();
    await this.compare();
    await this.nothingLost();

    // Decide everything on one computer.
    const decider = this.pick(this.clients)!;
    for (let round = 0; ; round++) {
      const open = await this.conflicts(decider);
      if (!open.length) break;
      expect(round).toBeLessThan(5);
      decider.use();
      for (const conflict of (await decider.app.engine.listConflicts()).sort((a, b) => a.entity < b.entity ? -1 : 1)) {
        // Deciding about a collection can settle its subcollections too.
        if (!(await decider.app.engine.listConflicts()).some((c: any) => c.id === conflict.id)) continue;
        const choice = conflict.canKeepBoth && this.chance(0.3) ? "both" : this.chance(0.5) ? "local" : "remote";
        await decider.app.engine.resolveConflict(conflict.id, choice);
      }
      await this.settle();
    }
    for (const client of this.clients) expect(await this.conflicts(client)).toEqual([]);
    await this.compare();
    await this.nothingLost();
  }
}

afterEach(() => { restoreClock(); vi.restoreAllMocks(); });

const seeds = Array.from({ length: SEEDS }, (_, i) => FIRST + i);

const run = async (seed: number, size: number, oldTag?: string, loses = false, breaks = false) => {
  const run = new Run(seed, size, oldTag, loses, breaks);
  vi.spyOn(Math, "random").mockImplementation(random(-seed)); // every run of a seed is the same
  try {
    await run.go();
  } catch (err: any) {
    err.message += `\n--- seed ${seed}, ${size} computers ---\n${run.history.slice(-(Number(process.env.CONVERGENCE_HISTORY) || 60)).join("\n")}\n${await run.differences()}`;
    throw err;
  }
};

describe.each([2, 3])("%i computers", size => {
  it.each(seeds)("converge without losing anything (seed %i)", seed => run(seed, size));
});

describe("two computers that lose their database", () => {
  it.each(seeds)("converge without losing what the library and the cloud still have (seed %i)", seed => run(seed, 2, undefined, true));
  it.skipIf(!oldVersion(OLD_VERSIONS[0])).each(seeds)("also next to an old version (seed %i)", seed => run(seed, 2, OLD_VERSIONS[0], true));
});

describe("two computers where some objects cannot be read for a while", () => {
  it.each(seeds)("converge without losing anything (seed %i)", seed => run(seed, 2, undefined, false, true));
  it.each(seeds)("also when they lose their database (seed %i)", seed => run(seed, 2, undefined, true, true));
  it.skipIf(!oldVersion(OLD_VERSIONS[0])).each(seeds)("also next to an old version (seed %i)", seed => run(seed, 2, OLD_VERSIONS[0], false, true));
});

describe.each(OLD_VERSIONS)("two computers and one with %s", tag => {
  it.skipIf(!oldVersion(tag)).each(seeds)("the two converge without losing what was done on them (seed %i)", seed => run(seed, 2, tag));
});
