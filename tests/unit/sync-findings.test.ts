import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync, time } from "../world/world";

/**
 * The scenarios of the audit, one by one, with the names of its findings.
 * WORLD_SOURCE=v0.1.11 npx vitest run sync-findings shows them failing there.
 */
afterEach(restoreClock);

const F = "/ZotCloud";
const book = (title: string) => (i: any) => i.setField("title", title);

/** Two computers sharing a folder. `files`: 0.1.11 cannot join without a list of files (A-20). */
async function pair(before: (a: Client) => Promise<void> = async () => {}, files = true) {
  const cloud = new Cloud();
  const a = new Client("A", cloud), b = new Client("B", cloud);
  a.files = b.files = true;
  await a.start(); await b.start();
  await before(a);
  if (files) cloud.put(`${F}/attachments/_manifest.json`, JSON.stringify({ files: {} }));
  await connect(a); await connect(b);
  const both = async (...order: Client[]) => { for (const client of order.length ? order : [a, b]) await sync(client); };
  return { cloud, a, b, both };
}
const texts = (cloud: Cloud) => [...cloud.files].filter(([path]) => /changelog|snapshots/.test(path)).map(([, text]) => text).join("\n");
const conflicts = async (client: Client) => { client.use(); return client.app.engine.listConflicts(); };

describe("edits and deletions", () => {
  it("A-01: old changes are not repeated over newer ones", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "book", book("v0")), victim = await newItem(a, "book", book("victim"));
    await both();
    await change(b, b.item(item.key), book("edited on B"));
    b.use(); await b.item(victim.key).eraseTx();
    await both(b, a);
    await newItem(a, "book", book("unrelated"));
    await both(a, b);
    expect(b.view().items[item.key].title).toBe("edited on B");
    expect(b.view().items[victim.key]).toBeUndefined();
  });

  it("A-02: Trash is Trash everywhere, with children, and restoring restores them", async () => {
    const { a, b, both } = await pair();
    const paper = await newItem(a, "book", book("P"));
    const note = await newItem(a, "note", i => { i.parentKey = paper.key; i.setNote("n"); });
    await both();
    await change(a, paper, i => { i.deleted = true; });
    await both();
    expect(b.erased).toEqual([]);
    expect(b.view().trash).toEqual([paper.key]);
    await change(a, paper, i => { i.deleted = false; });
    await both();
    expect(Object.keys(b.view().items).sort()).toEqual([paper.key, note.key].sort());
  });

  it("A-02: erasing on one computer moves to the Trash on the other", async () => {
    const { a, b, both } = await pair();
    const paper = await newItem(a, "book", book("P"));
    await both();
    a.use(); await paper.eraseTx();
    await both();
    expect(b.erased).toEqual([]);
    expect(b.view().trash).toEqual([paper.key]);
    await both(b, a);
    expect(a.item(paper.key)).toBeNull();
  });

  it("A-03: different fields changed at the same time are both kept", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "journalArticle", book("T"));
    await both();
    await change(a, item, i => i.setField("date", "2001"));
    await change(b, b.item(item.key), i => i.setField("volume", "77"));
    await both(a, b, a, b);
    for (const client of [a, b]) expect(client.view().items[item.key]).toMatchObject({ date: "2001", volume: "77" });
  });

  it("A-03, E-04, E-21: erased there, edited here: the work stays, once in the list of conflicts", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "book", book("T"));
    await both();
    a.use(); await item.eraseTx();
    await change(b, b.item(item.key), book("renamed"));
    const note = await newItem(b, "note", i => { i.parentKey = item.key; i.setNote("work"); });
    await both(a, b);
    expect(b.view().items[item.key].title).toBe("renamed");
    expect(b.view().items[note.key].note).toBe("work");
    for (let i = 0; i < 3; i++) await both(b, a);
    const list = await conflicts(b);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "delete", title: "renamed", remote: { deviceName: "Computer A" } });
    expect(b.app.state.conflictCount).toBe(1);
    await b.app.engine.resolveConflict(list[0].id, "local");
    expect(b.app.state.conflictCount).toBe(0);
    await both(b, a);
    expect(a.view().items[item.key].title).toBe("renamed");
    expect(a.view().items[note.key].note).toBe("work");
  });

  it("A-03: a note written under an item that was erased elsewhere is not hidden", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "book", book("T"));
    await both();
    a.use(); await item.eraseTx();
    const note = await newItem(b, "note", i => { i.parentKey = item.key; i.setNote("work"); });
    await both(a, b);
    expect(b.view().items[item.key]?.title).toBe("T");
    expect(b.view().items[note.key]?.note).toBe("work");
  });

  it("A-13: Trash and undo before the sync publishes one change, the final state", async () => {
    const { cloud, a, b, both } = await pair();
    const item = await newItem(a, "book", book("T"));
    await both();
    await change(a, item, i => { i.deleted = true; });
    await change(a, item, i => { i.deleted = false; });
    const files = cloud.names(`${F}/changelog/dev-A`);
    await both();
    const sent = cloud.names(`${F}/changelog/dev-A`).filter(name => !files.includes(name)).flatMap(name => cloud.json(`${F}/changelog/dev-A/${name}`));
    expect(sent.filter((e: any) => e.type === "delete")).toEqual([]);
    expect(sent.length).toBeLessThanOrEqual(1);
    expect(b.view().items[item.key].title).toBe("T");
  });

  it("A-16: removing all tags, creators, fields and collections arrives", async () => {
    const { a, b, both } = await pair();
    const collection = await newCollection(a, "C");
    const item = await newItem(a, "journalArticle", i => {
      i.setField("title", "T"); i.setField("volume", "3"); i.setTags([{ tag: "x" }]); i.setCollections([collection.id]);
      i.setCreators([{ lastName: "L", creatorType: "author" }]);
    });
    await both();
    await change(a, item, i => { i.setField("volume", ""); i.setTags([]); i.setCreators([]); i.setCollections([]); });
    await both(a, b, a, b);
    for (const client of [a, b]) {
      const view = client.view().items[item.key];
      expect(view).toMatchObject({ tags: [], creators: [], collections: [] });
      expect(view.volume).toBeUndefined();
    }
  });

  it("A-17: a collection in the Trash, with what is below it, and back", async () => {
    const { a, b, both } = await pair();
    const top = await newCollection(a, "Top"), sub = await newCollection(a, "Sub", top.key);
    await both();
    await change(a, top, c => { c.deleted = true; });
    await both();
    expect(b.view().trash).toEqual([top.key, sub.key].sort());
    expect(b.erased).toEqual([]);
  });

  it("A-21: a deletion made before this computer's first regular sync counts", async () => {
    let item: any;
    const { a, b, both } = await pair(async a => { item = await newItem(a, "book", book("T")); });
    b.use(); await b.item(item.key).eraseTx();
    await both(b, a);
    expect(a.view().items[item.key]).toBeUndefined();
    expect(a.view().trash).toEqual([item.key]);
  });

  it("A-23: an edit made after the clock was set back is sent", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "book", book("T"));
    await both();
    a.skew = -30 * 86400_000;
    await change(a, item, book("later"));
    await both();
    expect(b.view().items[item.key].title).toBe("later");
  });

  it("C-03: what the user does while remote data arrives is sent, and nothing is echoed", async () => {
    const { cloud, a, b } = await pair();
    for (let i = 0; i < 150; i++) await newItem(a, "book", book(`T${i}`));
    await sync(a);
    b.use();
    // The user adds an item right after each of the first remote ones is saved.
    const own: string[] = [], saving: Promise<void>[] = [], { prototype } = b.zotero.Item, save = prototype.saveTx;
    prototype.saveTx = async function (...args: any[]) {
      const result = await save.apply(this, args);
      if (own.length < 20) {
        const item = new b.zotero.Item("book");
        item.setField("title", "mine");
        own.push("");
        const n = own.length - 1;
        saving.push(save.call(item).then(() => { own[n] = item.key; }));
      }
      return result;
    };
    await b.app.engine.syncNow({ manual: true });
    await Promise.all(saving);
    expect(own).toHaveLength(20);
    await sync(b);
    const sent = cloud.names(`${F}/changelog/dev-B`).flatMap(name => cloud.json(`${F}/changelog/dev-B/${name}`)).map((e: any) => e.entityKey);
    expect([...new Set(sent)].sort()).toEqual(own.sort());
  });
});

describe("what an item consists of", () => {
  it("A-04, A-05: a linked file stays one, where it is, on the computer that has it", async () => {
    let item: any;
    const { a, b, both } = await pair(async a => {
      item = await newItem(a, "attachment", i => { i.attachmentLinkMode = 2; i.attachmentPath = "/home/a/x.pdf"; i.setField("title", "T"); });
    });
    const later = await newItem(a, "book", book("later"));
    await both();
    expect(b.view().items[later.key]?.title).toBe("later");
    expect(b.item(item.key).saved).toMatchObject({ linkMode: 2 });
    await change(b, b.item(item.key), book("renamed on B"));
    await both(b, a);
    expect(a.item(item.key).saved).toMatchObject({ linkMode: 2, path: "/home/a/x.pdf", fields: { title: "renamed on B" } });
  });

  it("A-04: a web page snapshot arrives as one", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "attachment", i => {
      i.attachmentLinkMode = 1; i.attachmentPath = "storage:page.html"; i.attachmentContentType = "text/html"; i.setField("title", "T");
    });
    await both();
    expect(b.item(item.key).saved).toMatchObject({ linkMode: 1, contentType: "text/html" });
  });

  it("A-15: notes of attachments, institutions, related items and dates survive a round trip", async () => {
    const { a, b, both } = await pair();
    const other = await newItem(a, "book", book("other"));
    const item = await newItem(a, "book", i => {
      i.setField("title", "T"); i.setCreators([{ lastName: "World Health Organization", fieldMode: 1, creatorType: "author" }]);
      i.setRelations({ "dc:relation": [`http://zotero.org/users/local/A1/items/${other.key}`] });
      i.dateAdded = "2001-02-03 04:05:06";
    });
    const file = await newItem(a, "attachment", i => { i.attachmentLinkMode = 3; i.setField("url", "http://x"); i.setNote("my note"); });
    await both();
    await change(b, b.item(item.key), book("T2"));
    await change(b, b.item(file.key), book("A2"));
    await both(b, a);
    expect(a.view()).toEqual(b.view());
    expect(a.view().items[item.key]).toMatchObject({ title: "T2", creators: ["1//World Health Organization/1"], relations: [other.key] });
    expect(a.view().items[file.key]).toMatchObject({ title: "A2", note: "my note" });
    expect(b.item(item.key).saved.dateAdded).toBe("2001-02-03 04:05:06");
  });

  it("B-12: no directory of a stored file leaves the computer", async () => {
    const { cloud, a, both } = await pair(async a => {
      await newItem(a, "attachment", i => { i.attachmentLinkMode = 0; i.attachmentPath = "storage:one.pdf"; });
    });
    await newItem(a, "attachment", i => { i.attachmentLinkMode = 0; i.attachmentPath = "storage:two.pdf"; });
    await both();
    expect(texts(cloud)).toContain("two.pdf");
    expect(texts(cloud)).not.toContain("/data/storage");
  });

  it("A-06: groups are matched by their ID, and one this computer lacks is no obstacle", async () => {
    const cloud = new Cloud();
    const [a, b, c] = ["A", "B", "C"].map(name => new Client(name, cloud));
    a.groups.set(5, 777);
    b.groups.set(9, 777); b.groups.set(5, 888); // the number of A's group is another group here
    for (const client of [a, b, c]) await client.start();
    cloud.put(`${F}/attachments/_manifest.json`, JSON.stringify({ files: {} }));
    await connect(a); await connect(b); await connect(c);
    const inGroup = await newItem(a, "book", i => { i.libraryID = 5; i.setField("title", "group"); });
    const own = await newItem(a, "book", book("own"));
    for (const client of [a, b, c]) expect(await sync(client)).toBe(true);
    for (const client of [b, c]) expect(client.item(own.key)?.saved.fields.title).toBe("own");
    expect(b.item(inGroup.key, 9)?.saved.fields.title).toBe("group");
    expect(b.item(inGroup.key, 5)).toBeNull();
    expect([...c.items.values()].map(i => i.key)).toEqual([own.key]);
  });
});

describe("the cloud folder", () => {
  it("A-20: a second computer can join when there was never a file", async () => {
    let item: any;
    const { b } = await pair(async a => { item = await newItem(a, "book", book("T")); }, false);
    expect(b.view().items[item.key].title).toBe("T");
  });

  for (const [what, answer] of [["500", () => { throw new Error("500"); }], ["a login page", null]] as const) {
    it(`A-10, D-15: manifest.json answered with ${what} is never replaced by an empty one`, async () => {
      const { cloud, a, b, both } = await pair();
      await both();
      const path = `${F}/manifest.json`;
      const devices = Object.keys(cloud.json(path).devices);
      const good = cloud.files.get(path)!;
      await newItem(a, "book", book("T"));
      let shown = "";
      a.onRequest = (method, p) => {
        if (method !== "GET" || p !== path) { if (shown && cloud.files.get(path) === "<html>") cloud.files.set(path, good); return; }
        shown = "yes";
        if (answer) answer(); else cloud.files.set(path, "<html>");
      };
      expect(await sync(a)).toBe(false);
      a.onRequest = () => {};
      if (cloud.files.get(path) === "<html>") cloud.files.set(path, good);
      expect(Object.keys(cloud.json(path).devices)).toEqual(devices);
      expect(await sync(a)).toBe(true);
      expect(await sync(b)).toBe(true);
      expect(Object.keys(b.view().items)).toHaveLength(1);
    });
  }

  it("connecting while manifest.json cannot be read does not start a new library over the old one", async () => {
    const { cloud } = await pair(async a => { await newItem(a, "book", book("T")); });
    const before = new Map(cloud.files);
    const c = new Client("C", cloud);
    await c.start();
    await newItem(c, "book", book("other"));
    c.onRequest = (method, path) => { if (method === "GET" && path.endsWith("/manifest.json")) throw new Error("timeout"); };
    await expect(connect(c)).rejects.toThrow("timeout");
    expect(cloud.files).toEqual(before);
    c.onRequest = () => {};
    await sync(c);
    expect(Object.keys(c.view().items)).toHaveLength(2);
  });

  it("A-11: after Force, Push and Pull the others still get this computer's changes", async () => {
    const { a, b, both } = await pair();
    const item = await newItem(a, "book", book("T"));
    for (let i = 0; i < 6; i++) { await change(a, item, book(`t${i}`)); await both(); }
    for (const operation of ["forceFullSync", "pullFromCloud", "pushToCloud"]) {
      a.use(); await a.app.engine[operation]();
      await change(a, item, book(`after ${operation}`));
      await both(); await both();
      expect(b.view().items[item.key].title).toBe(`after ${operation}`);
    }
  });

  it("A-12: Force does not bring back what is only in an old snapshot", async () => {
    let item: any;
    const { a, b, both } = await pair(async a => { item = await newItem(a, "book", book("T")); });
    a.use(); await item.eraseTx();
    await both(); await both();
    b.use(); await b.app.engine.forceFullSync();
    expect(b.view().items).toEqual({});
    await both();
    for (const client of [a, b]) expect(client.view().items).toEqual({});
  });

  it("A-12: Force sends deletions that were waiting", async () => {
    let one: any, two: any;
    const { a, b, both } = await pair(async a => { one = await newItem(a, "book", book("1")); two = await newItem(a, "book", book("2")); });
    a.use(); await one.eraseTx();
    await both();
    a.use(); await two.eraseTx();
    await a.app.engine.forceFullSync();
    b.use(); await b.app.engine.forceFullSync();
    await both(); await both();
    for (const client of [a, b]) expect(client.view().items).toEqual({});
  });

  it("A-14: Pull takes the newest state, whatever the order of the folders", async () => {
    for (const [first, last] of [[0, 1], [1, 0]]) {
      const { a, b, both } = await pair();
      const item = await newItem(a, "book", book("T"));
      await both();
      const older = [a, b][first], newer = [a, b][last];
      await change(older, older.item(item.key), book("older"));
      await both(older, newer);
      await change(newer, newer.item(item.key), book("newer"));
      await both(newer, older);
      for (const client of [a, b]) {
        client.use(); await client.app.engine.pullFromCloud();
        expect(client.view().items[item.key].title).toBe("newer");
      }
    }
  });

  it("D-03: a deletion a failed connection has not received survives Force", async () => {
    const one = new Cloud(), two = new Cloud();
    for (const cloud of [one, two]) cloud.put(`${F}/attachments/_manifest.json`, JSON.stringify({ files: {} }));
    const a = new Client("A", one), b = new Client("B", two);
    await a.start(); await b.start();
    const item = await newItem(a, "book", book("T"));
    await connect(a); await connect(a, "gdrive", two); await connect(b);
    a.use(); await item.eraseTx();
    let dead = true;
    const provider = a.app.engine.getConnection("gdrive").provider;
    for (const name of Object.keys(provider)) {
      const real = provider[name];
      if (typeof real === "function" && name !== "getName") provider[name] = (...args: any[]) => { if (dead) throw new Error("503"); return real(...args); };
    }
    await a.app.engine.forceFullSync().catch(() => {});
    dead = false;
    await sync(a); await sync(b);
    expect(b.view().items).toEqual({});
  });

  it("C-09: connecting waits for a running sync instead of mixing with it", async () => {
    const one = new Cloud(), two = new Cloud();
    const a = new Client("A", one);
    await a.start();
    await connect(a);
    for (let i = 0; i < 5; i++) await newItem(a, "book", book(`T${i}`));
    const order: string[] = [];
    one.log.push = () => order.push("one");
    two.log.push = () => order.push("two");
    const running = a.app.engine.syncNow({ manual: true });
    a.clouds!.gdrive = two;
    a.app.engine.addProvider("gdrive", a.provider(two), F);
    await a.app.engine.initialSyncForConnection("gdrive");
    await running;
    // First all of the one, then the other, never in turns.
    expect(order.filter((name, i) => name !== order[i - 1])).toEqual(["one", "two"]);
    for (const cloud of [one, two]) expect(Object.keys(cloud.json(`${F}/manifest.json`).devices)).toEqual(["dev-A"]);
    const sent = one.names(`${F}/changelog/dev-A`).flatMap(name => one.json(`${F}/changelog/dev-A/${name}`));
    expect(new Set(sent.map((e: any) => e.entityKey)).size).toBe(5);
  });

  it("C-14: the change log is compacted, and a computer that slept meanwhile misses nothing", async () => {
    const { cloud, a, b, both } = await pair();
    const item = await newItem(a, "book", book("T")), gone = await newItem(a, "book", book("gone"));
    await both();
    await change(b, b.item(item.key), i => i.setField("extra", "from B, offline"));
    a.use(); await gone.eraseTx();
    for (let i = 0; i < 130; i++) { await change(a, item, book(`t${i}`)); await sync(a); }
    const logs = cloud.names(`${F}/changelog/dev-A`).length;
    expect(logs).toBeLessThan(110);
    time.now += 2 * 86400_000;
    for (let i = 0; i < 25; i++) { await change(a, item, book(`u${i}`)); await sync(a); }
    expect(cloud.names(`${F}/changelog/dev-A`).length).toBeLessThan(25);
    expect(cloud.names(`${F}/snapshots`).filter(name => /^\d+\.json$/.test(name)).length).toBeLessThanOrEqual(2);
    await both(b, a);
    expect(b.view().items).toEqual(a.view().items);
    expect(b.view().items[item.key]).toMatchObject({ title: "u24", extra: "from B, offline" });
    expect(b.view().trash).toEqual([gone.key]); // erased on A
    expect(b.view().items[gone.key]).toBeUndefined();
    expect(await conflicts(b)).toEqual([]);
    // And one that joins now.
    const c = new Client("C", cloud);
    await c.start(); await connect(c);
    expect(c.view().items).toEqual(a.view().items);
  });

  it("Push from another computer: what only this one has is sent again, nothing is lost here", async () => {
    const { a, b, both } = await pair();
    const known = await newItem(a, "book", book("known"));
    await both();
    const own = await newItem(b, "book", book("only on B"));
    await sync(b); // A has not seen it when it pushes
    a.use(); await a.app.engine.pushToCloud();
    await both(b, a);
    for (const client of [a, b]) expect(Object.keys(client.view().items).sort()).toEqual([known.key, own.key].sort());
  });

  it("after Delete cloud data nothing but new changes goes up, and nothing is lost", async () => {
    const { cloud, a } = await pair(async a => { await newItem(a, "book", book("T")); });
    a.use(); await a.app.engine.deleteAllCloudData();
    a.use(); await sync(a);
    expect([...cloud.files.keys()].filter(path => /snapshots|changelog/.test(path))).toEqual([]);
    expect(Object.keys(a.view().items)).toHaveLength(1);
    const item = await newItem(a, "book", book("new"));
    await sync(a);
    expect(texts(cloud)).toContain(item.key);
  });
});
