import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync } from "../world/world";
import { OLD_VERSIONS, oldVersion } from "../world/legacy";

/**
 * G-15: Zotero loads only the library that is selected when it starts. With a
 * group selected, nothing of My Library can be read before ZotCloud has it loaded.
 */
afterEach(restoreClock);

const fill = async (client: Client, count = 12) => {
  const collection = await newCollection(client, "Top");
  const sub = await newCollection(client, "Sub", collection.key);
  const items: any[] = [];
  for (let i = 0; i < count; i++) {
    items.push(await newItem(client, "journalArticle", o => {
      o.setField("title", `T${i}`); o.setField("date", "2000"); o.setTags([{ tag: "x" }]);
      o.setCreators([{ lastName: `D${i}`, creatorType: "author" }]); o.setCollections([i % 2 ? collection.id : sub.id]);
    }));
  }
  await newItem(client, "note", o => { o.parentKey = items[0].key; o.setNote("n"); });
  const attachment = await newItem(client, "attachment", o => { o.parentKey = items[0].key; o.attachmentLinkMode = 3; o.setField("url", "http://a/"); });
  return { items, attachment, collection, sub };
};
/** Zotero is started again with another library selected. */
const restartOnGroup = async (client: Client) => {
  await client.stop();
  client.notLoaded = [1];
  await client.start();
};
const all = async (...clients: Client[]) => { for (let n = 0; n < 3; n++) for (const client of clients) await sync(client); };
const states = async (client: Client) => {
  client.use();
  return client.app.replica.store.getMany(await client.app.replica.store.allIds());
};
const conflictFree = async (client: Client) => {
  client.use();
  expect(await client.app.engine.listConflicts()).toEqual([]);
  expect(await client.app.engine.listConflicts({ resolved: true })).toEqual([]);
};

describe("another library is selected when Zotero starts", () => {
  it("first connect sends the whole library, and a second computer receives it", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start();
    await fill(a);
    await restartOnGroup(a);
    await connect(a);
    expect(a.app.state.status).toBe("idle");
    await restartOnGroup(b);
    await connect(b); await all(a, b);
    expect(b.view()).toEqual(a.view());
    expect(Object.keys(b.view().items)).toHaveLength(14);
  });

  it("remote changes are applied to the existing objects, and the plan readers see the library", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start();
    const { items, collection } = await fill(a);
    await connect(a); await connect(b); await all(a, b);
    await change(b, b.item(items[2].key), o => { o.setField("title", "from B"); o.setTags([{ tag: "y" }]); });
    await change(b, b.collection(collection.key), o => { o.name = "renamed"; });
    await sync(b);
    await restartOnGroup(a);
    expect(await sync(a)).toBe(true);
    expect(a.view()).toEqual(b.view());
    await conflictFree(a);
    await a.stop(); await a.start(); a.use();
    const plan = await a.app.engine.planPush();
    expect(plan.blockers).toEqual([]);
    expect(plan.replaces.itemsOnlyInCloud).toEqual([]);
  });

  it("edits made while ZotCloud was off, and reports about unloaded objects, are recorded", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start();
    const { items, collection } = await fill(a);
    await connect(a); await connect(b); await all(a, b);
    await a.stop();
    a.observers = [];
    await change(a, items[1], o => o.setField("title", "missed"));
    await change(a, collection, o => { o.deleted = true; });
    await a.start(); // only now is another library selected
    await restartOnGroup(a);
    // Reported before anything has loaded the library, like Zotero's own sync does.
    items[3].d.fields.title = items[3].saved.fields.title = "reported";
    a.use();
    await a.notify("modify", "item", [items[3].id], {});
    await all(a, b);
    expect(b.view()).toEqual(a.view());
    expect(b.view().items[items[1].key].title).toBe("missed");
    expect(b.view().items[items[3].key].title).toBe("reported");
    expect(b.view().trash).toHaveLength(2);
    await conflictFree(b);
  });

});

for (const tag of OLD_VERSIONS) describe.skipIf(!oldVersion(tag))(`first start after an upgrade from ${tag}, with another library selected`, () => {
  const history = async () => {
    const cloud = new Cloud();
    cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
    const a = new Client("A", cloud, oldVersion(tag)!), b = new Client("B", cloud);
    await a.start(); await b.start();
    const made = await fill(a);
    await connect(a); await sync(a);
    await connect(b); await all(b, a);
    return { cloud, a, b, ...made };
  };
  const upgrade = async (client: Client) => { client.source = ""; client.notLoaded = [1]; await client.start(); };

  it("records every object and sends the unsent edits only", async () => {
    const { a, b, items } = await history();
    await change(a, items[4], o => o.setField("title", "unsent"));
    const before = a.view();
    await upgrade(a);
    expect(await sync(a)).toBe(true);
    const known = await states(a);
    expect(known.size).toBe(16);
    expect((known.get(`u/item/${items[7].key}`) as any).s["*"]).toBe("=");
    await sync(b); await all(a, b);
    expect(a.view()).toEqual(before);
    expect(b.view().items[items[4].key].title).toBe("unsent");
    await conflictFree(a); await conflictFree(b);
  });

  it("is repeated until the library can be read; edits and erasures made meanwhile count", async () => {
    const { a, b, items } = await history();
    let busy = true;
    a.onLoad = () => { if (busy) throw new Error("database is locked"); };
    await upgrade(a);
    expect(await sync(a)).toBe(false);
    expect(a.app.state.status).toBe("error");
    expect(a.app.transferMonitor.getState().notices.map((n: any) => n.text).join()).toMatch(/library/);
    items[2].here = items[3].here = true; // the user opens them
    await change(a, items[2], o => o.setField("title", "while it failed"));
    a.use(); await items[3].eraseTx();
    expect(await sync(a)).toBe(false);
    await a.stop(); await a.start();
    expect(await sync(a)).toBe(false);
    busy = false;
    expect(await sync(a)).toBe(true);
    expect(a.app.transferMonitor.getState().notices).toEqual([]);
    await all(a, b);
    expect(b.view().items[items[2].key].title).toBe("while it failed");
    expect(b.view().items[items[3].key]).toBeUndefined(); // in the Trash there
    expect(b.view().items).toEqual(a.view().items);
    await conflictFree(a); await conflictFree(b);
  });

  it("one unreadable item is left out, and its unsent edit is found when it can be read", async () => {
    const { a, b, items } = await history();
    await change(a, items[6], o => o.setField("title", "unsent"));
    await change(a, items[7], o => o.setField("title", "sent"));
    items[6].broken = true;
    await upgrade(a);
    expect(await sync(a)).toBe(true);
    a.use();
    expect(await a.app.replica.store.getMeta("seeded")).toBeDefined();
    expect((await states(a)).has(`u/item/${items[6].key}`)).toBe(false);
    await all(a, b);
    expect(b.view().items[items[7].key].title).toBe("sent");
    expect(b.view().items[items[6].key].title).toBe("T6");
    items[6].broken = false;
    await all(a, b);
    expect((await states(a)).size).toBe(16);
    expect(a.view().items[items[6].key].title).toBe("unsent");
    b.use();
    const visible = [b.view().items[items[6].key].title, ...(await b.app.engine.listConflicts()).flatMap((c: any) => c.fields.map((f: any) => f.remote))];
    expect(visible).toContain("unsent");
  });
});
