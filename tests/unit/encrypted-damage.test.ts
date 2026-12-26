import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, newItem, restoreClock, sync } from "../world/world";
import { MemoryCloud, str } from "./crypto-cloud";
import { fakeLogins } from "./credential-helpers";
import { referenceKeys, referenceName } from "./reference-crypto";
import { changed, Cloud as FileCloud, createClient as createFileClient } from "./file-world";
import { ENCRYPTED, mode } from "./sealed-world";

/** What happens in an encrypted folder when the server damages a list or a change file. */
const PASS = "patru cuvinte fara legatura";
const F = "/Z";
const DAMAGE: Record<string, (data: Uint8Array) => Uint8Array> = {
  "cut off": data => data.slice(0, -9),
  emptied: () => new Uint8Array(0),
  altered: (data) => { const copy = data.slice(); copy[copy.length >> 1] ^= 1; return copy; },
};
afterEach(restoreClock);

async function computer(name: string, mem: MemoryCloud, first = false): Promise<any> {
  const c: any = new Client(name, new Cloud());
  await c.start();
  const folder = await import("../../src/modules/crypto/folder");
  const errors = await import("../../src/modules/utils/errors");
  c.logins = fakeLogins(10);
  c.on = () => { c.use(); (globalThis as any).Services.logins = c.logins; return c; };
  c.sync = () => { c.on(); return sync(c); };
  c.add = async (title: string) => { c.on(); return newItem(c, "book", (i: any) => i.setField("title", title)); };
  c.edit = async (key: string, field: string, value: string) => { c.on(); await change(c, c.item(key), (i: any) => i.setField(field, value)); };
  c.titles = () => Object.values(c.view().items).map((i: any) => i.title).sort();
  c.notices = () => c.app.transferMonitor.getState().notices.map((n: any) => n.text).join("\n");
  c.join = async () => {
    c.on();
    const provider = mem.provider({ errors });
    if (first) await folder.createEncryptedFolder(provider, "webdav", F, PASS, PASS);
    else await folder.joinEncryptedFolder(provider, "webdav", F, PASS);
    c.app.engine.addProvider("webdav", provider, F);
    await c.app.engine.initialSyncForConnection("webdav");
    return c;
  };
  return c;
}
async function pair() {
  const mem = new MemoryCloud();
  const a = await computer("A", mem, true), b = await computer("B", mem);
  const item = await a.add("T0");
  await a.join(); await b.join();
  for (const c of [a, b, a, b]) await c.sync();
  const keys = referenceKeys(str(mem.get(`${F}/encryption.json`)), PASS);
  const stored = (path: string) => {
    let parent = "", result = F;
    for (const name of path.split("/")) { result += `/${referenceName(keys, parent, name)}`; parent = parent ? `${parent}/${name}` : name; }
    return result;
  };
  return { mem, a, b, item, stored };
}

const same = (x: Uint8Array, y: Uint8Array) => Buffer.compare(Buffer.from(x), Buffer.from(y)) === 0;
const erased = (c: any) => { c.on(); return c.erased; };

describe.skipIf(ENCRYPTED)("a damaged manifest.json in an encrypted folder", () => {
  it.each(Object.keys(DAMAGE))("%s: nothing is touched until the user asks for a new one; then everybody goes on", async (kind) => {
    const { mem, a, b, item, stored } = await pair();
    const at = stored("manifest.json"), bad = DAMAGE[kind](mem.get(at));
    mem.put(at, bad);
    await a.edit(item.key, "title", "after"); await b.edit(item.key, "date", "2005");
    const before = mem.paths();
    mem.requests = [];
    for (const c of [a, b, a]) expect(await c.sync()).toBe(false);
    a.on();
    for (const action of ["forceFullSync", "planPush", "pullFromCloud"]) {
      await expect(a.app.engine[action]()).rejects.toThrow("zotcloud-enc-damaged-list"); // it names the way out
    }
    expect(mem.writes()).toEqual([]);
    expect(a.notices()).toContain("zotcloud-enc-damaged-list");
    const gate = a.app.engine.getConnections()[0].provider;
    expect(gate.damagedLists).toEqual(["manifest.json"]);

    mem.received = [];
    const { copies } = await a.app.engine.rebuildLists("webdav");
    expect(copies).toEqual([expect.stringMatching(/^manifest\.damaged-[0-9a-f]{8}\.json$/)]);
    expect(same(new Uint8Array(await gate.download(`${F}/${copies[0]}`)), bad)).toBe(true);
    expect(mem.writes().filter(w => !/^PUT/.test(w))).toEqual([]);
    expect(before.filter(p => !mem.files.has(p))).toEqual([]); // nothing deleted
    expect(gate.damagedLists).toEqual([]);
    for (const c of [a, b, a, b]) expect(await c.sync()).toBe(true);
    for (const c of [a, b]) {
      expect(c.view().items[item.key]).toMatchObject({ title: "after", date: "2005" });
      expect(erased(c)).toEqual([]);
      expect(await c.app.engine.listConflicts()).toEqual([]);
      expect(c.notices()).not.toContain("damaged");
    }
    const manifest = JSON.parse(new TextDecoder().decode(await b.app.engine.getConnections()[0].provider.download(`${F}/manifest.json`)));
    expect(Object.keys(manifest.devices).sort()).toEqual(["dev-A", "dev-B"]);
    expect(manifest.pushId).toBeTruthy(); // so that everybody compared
    const received = Buffer.concat(mem.received.map(r => Buffer.from(r))).toString("latin1");
    for (const word of ["dev-A", "vectorClock", "manifest.damaged"]) expect(received).not.toContain(word);
  });

  it("a push nobody could read about: what it removed is sent again", async () => {
    const { mem, a, b, stored } = await pair();
    await b.add("only on B"); await b.sync();
    a.on(); await a.app.engine.pushToCloud({ plan: await a.app.engine.planPush() });
    mem.put(stored("manifest.json"), new Uint8Array(0));
    expect(await b.sync()).toBe(false);
    a.on(); await a.app.engine.rebuildLists("webdav");
    for (const c of [b, a]) expect(await c.sync()).toBe(true);
    expect(a.titles()).toEqual(["T0", "only on B"]);
  });

  it("a new computer that joins can do it too", async () => {
    const { mem, a, b, stored } = await pair();
    mem.put(stored("manifest.json"), new Uint8Array(0));
    const c = await computer("C", mem);
    await c.add("from C");
    await expect(c.join()).rejects.toThrow("zotcloud-enc-damaged-list");
    await c.app.engine.rebuildLists("webdav");
    for (const each of [c, a, b]) expect(await each.sync()).toBe(true);
    for (const each of [a, b, c]) expect(each.titles()).toEqual(["T0", "from C"]);
  });

  it("is left alone when it can be read, is still being written, cannot be copied, or changes meanwhile", async () => {
    const { mem, a, stored } = await pair();
    const at = stored("manifest.json"), good = mem.get(at), bad = good.slice(0, 80);
    a.on();
    const { engine } = a.app;
    mem.requests = [];
    expect(await engine.rebuildLists("webdav")).toEqual({ copies: [], unlisted: 0 });
    expect(mem.writes()).toEqual([]);

    let reads = 0;
    const onRead = (next: Uint8Array, number: number) => {
      reads = 0;
      mem.put(at, bad);
      mem.before = (op, path) => { if (op === "GET" && path === at && ++reads === number) mem.put(at, next); };
    };
    onRead(good, 2); // the rest arrives between the two looks
    expect((await engine.rebuildLists("webdav")).copies).toEqual([]);
    onRead(good.slice(0, 200), 2); // more of it, not all
    await expect(engine.rebuildLists("webdav")).rejects.toThrow();
    expect(mem.writes()).toEqual([]);

    mem.put(at, bad);
    mem.before = (op) => { if (op === "PUT") throw new Error("507"); };
    await expect(engine.rebuildLists("webdav")).rejects.toThrow("507");
    expect(same(mem.get(at), bad)).toBe(true);

    // The copy does not arrive whole.
    mem.before = () => {};
    const store = mem.put.bind(mem);
    mem.put = (path, data) => store(path, path === at ? data : (data as Uint8Array).slice(0, 90));
    await expect(engine.rebuildLists("webdav")).rejects.toThrow("damaged");
    expect(same(mem.get(at), bad)).toBe(true);
    mem.put = store;

    // Another computer made a new one after the copy.
    let copied = false;
    mem.before = (op, path) => {
      if (op === "PUT" && path !== at) copied = true;
      if (copied && op === "LIST") { copied = false; mem.put(at, good); }
    };
    await expect(engine.rebuildLists("webdav")).rejects.toThrow();
    expect(same(mem.get(at), good)).toBe(true);
  });
});

describe.skipIf(ENCRYPTED)("a damaged change file in an encrypted folder", () => {
  const damaged = async () => {
    const all = await pair();
    const before = new Set(all.mem.paths());
    await all.a.add("one"); await all.a.sync();
    const file = all.mem.paths().find(p => !before.has(p))!;
    all.mem.put(file, all.mem.get(file).slice(0, -5));
    for (let i = 0; i < 2; i++) expect(await all.b.sync()).toBe(false);
    expect(all.b.notices()).toContain("zotcloud-enc-damaged-file-help");
    expect(all.b.app.engine.damagedFiles("webdav")).toEqual([{ mark: expect.stringMatching(/^log\/dev-A\//), name: expect.any(String), device: expect.stringMatching(/./) }]);
    expect(all.mem.files.has(file)).toBe(true);
    return { ...all, file };
  };
  it("Force on the computer that wrote it sends its content again", async () => {
    const { a, b } = await damaged();
    a.on(); await a.app.engine.forceFullSync();
    expect(await b.sync()).toBe(true);
    expect(b.titles()).toEqual(["T0", "one"]);
    expect(b.app.engine.damagedFiles("webdav")).toEqual([]);
    expect(b.notices()).not.toContain("damaged");
  });
  it("without that computer the user can go on; the file stays, also for others", async () => {
    const { mem, b, file } = await damaged();
    b.on(); await b.app.engine.goOnWithout("webdav", b.app.engine.damagedFiles("webdav"));
    const bytes = mem.get(file);
    await b.add("two");
    for (let i = 0; i < 2; i++) expect(await b.sync()).toBe(true);
    expect(b.notices()).not.toContain("damaged");
    expect(same(mem.get(file), bytes)).toBe(true);
    const c = await computer("C", mem);
    await expect(c.join()).rejects.toThrow("zotcloud-enc-damaged");
    expect(c.titles()).toEqual(["T0", "two"]);
    c.on(); await c.app.engine.goOnWithout("webdav", c.app.engine.damagedFiles("webdav"));
    expect(await c.sync()).toBe(true);
  });
});

describe.skipIf(ENCRYPTED)("a damaged list of attachments in an encrypted folder", () => {
  /** With files on a disk; the cloud gets only what the real gate sends. */
  async function withFiles(id: string, mem: MemoryCloud, first = false): Promise<any> {
    mode.encrypted = true;
    const client: any = await createFileClient(new FileCloud(), id);
    const folder = await import("../../src/modules/crypto/folder");
    const { manifestRepair } = await import("../../src/modules/core/cloud-log");
    manifestRepair.wait = 0;
    const provider = mem.provider({ errors: await import("../../src/modules/utils/errors") });
    if (first) await folder.createEncryptedFolder(provider, "webdav", F, PASS, PASS);
    else await folder.joinEncryptedFolder(provider, "webdav", F, PASS);
    client.engine.addProvider("webdav", provider, F);
    return client;
  }
  afterEach(() => { mode.encrypted = ENCRYPTED; });

  it.each(Object.keys(DAMAGE))("%s: made again from what was seen, the names in the folder and the library", async (kind) => {
    const mem = new MemoryCloud();
    const a = await withFiles("devA", mem, true);
    for (const key of ["AAAA1111", "AAAA2222"]) { a.add(key, `content ${key}`); await changed(a, key); }
    await a.sync();
    const original = JSON.parse(new TextDecoder().decode(await a.engine.getConnections()[0].provider.download(`${F}/attachments/_manifest.json`)));
    const b = await withFiles("devB", mem);
    b.add("BBBB1111", "content BBBB1111"); await changed(b, "BBBB1111");
    await b.sync(); // A has not seen this one
    const keys = referenceKeys(str(mem.get(`${F}/encryption.json`)), PASS);
    const dir = referenceName(keys, "", "attachments"), at = `${F}/${dir}/${referenceName(keys, "attachments", "_manifest.json")}`;
    const bad = DAMAGE[kind](mem.get(at));
    mem.put(at, bad);
    const before = mem.paths();

    a.use();
    a.add("AAAA3333", "content AAAA3333"); await changed(a, "AAAA3333");
    await a.sync();
    expect(a.uploads()).toHaveLength(1); // waits, and nothing is replaced
    expect(same(mem.get(at), bad)).toBe(true);
    const gate = a.engine.getConnections()[0].provider;
    expect(gate.damagedLists).toEqual(["attachments/_manifest.json"]);

    // Entries this computer never saw in the list, but whose item it has.
    const { store } = await import("../../src/modules/core/store").then(() => a.engine.replica);
    a.store.prepare("DELETE FROM seenEntries WHERE entry LIKE '%AAAA2222%'").run();
    a.engine.getConnections()[0].attachmentSync.manifests.seen = null;
    expect(await store.get("u/item/AAAA2222")).toMatchObject({ f: { hash: expect.stringMatching(/^\w{64}$/) } });
    const { copies, unlisted } = await a.engine.rebuildLists("webdav");
    // What was seen comes back as it was, not only as far as its name tells.
    const now = JSON.parse(new TextDecoder().decode(await gate.download(`${F}/attachments/_manifest.json`)));
    const seen = Object.entries(original.files).filter(([, e]: any) => e.itemKey === "AAAA1111");
    expect(seen).toHaveLength(1);
    for (const [hash, entry] of seen) expect(now.files[hash]).toEqual(entry);
    expect(copies).toEqual([expect.stringMatching(/^attachments\/_manifest\.damaged-\w{8}\.json$/)]);
    expect(same(new Uint8Array(await gate.download(`${F}/${copies[0]}`)), bad)).toBe(true);
    expect(before.filter(p => !mem.files.has(p))).toEqual([]);
    expect(unlisted).toBe(0); // the item from B has arrived, and says which file is its own

    await a.sync(); await b.sync(); await a.sync(); await b.sync();
    b.use();
    const list = JSON.parse(new TextDecoder().decode(await b.engine.getConnections()[0].provider.download(`${F}/attachments/_manifest.json`)));
    expect(Object.values(list.files).flatMap((e: any) => e.itemKeys).sort()).toEqual(["AAAA1111", "AAAA2222", "AAAA3333", "BBBB1111"]);
    for (const c of [a, b]) {
      for (const key of ["AAAA1111", "AAAA2222", "AAAA3333", "BBBB1111"]) expect(c.file(key), `${c.id} ${key}`).toBe(`content ${key}`);
      expect(c.uploads()).toEqual([]);
    }
    const files = mem.paths().filter(p => p.startsWith(`${F}/${dir}/`));
    expect(files).toHaveLength(6); // four files, the list, the copy: nothing was sent twice
  });

  it("a file whose item is unknown is counted, not listed under a guess, and not deleted", async () => {
    const mem = new MemoryCloud();
    const a = await withFiles("devA", mem, true);
    a.add("AAAA1111", "one"); await changed(a, "AAAA1111"); await a.sync();
    const gate = a.engine.getConnections()[0].provider;
    const hash = "ab".repeat(32);
    await gate.upload(`${F}/attachments/${hash}-abababab.pdf`, "somebody's");
    const keys = referenceKeys(str(mem.get(`${F}/encryption.json`)), PASS);
    mem.put(`${F}/${referenceName(keys, "", "attachments")}/${referenceName(keys, "attachments", "_manifest.json")}`, new Uint8Array(0));
    expect((await a.engine.rebuildLists("webdav")).unlisted).toBe(1);
    const list = JSON.parse(new TextDecoder().decode(await gate.download(`${F}/attachments/_manifest.json`)));
    expect(Object.values(list.files).map((e: any) => e.itemKey)).toEqual(["AAAA1111"]);
    expect(new TextDecoder().decode(await gate.download(`${F}/attachments/${hash}-abababab.pdf`))).toBe("somebody's");
  });
});
