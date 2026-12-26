import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync } from "../world/world";

/** G-21: one object that cannot be read, although its library is loaded, must not stop the others. */
afterEach(restoreClock);

const pair = async (joined = true) => {
  const cloud = new Cloud();
  const a = new Client("A", cloud), b = new Client("B", cloud);
  await a.start(); await b.start();
  const items: any[] = [];
  for (let i = 0; i < 4; i++) items.push(await newItem(a, "journalArticle", o => { o.setField("title", `T${i}`); o.setField("date", "2000"); }));
  if (joined) { await connect(a); await connect(b); await all(a, b); }
  return { cloud, a, b, items, bad: items[1] };
};
const all = async (...clients: Client[]) => { for (let n = 0; n < 3; n++) for (const client of clients) expect(await sync(client)).toBe(true); };
const notices = (client: Client) => { client.use(); return client.app.transferMonitor.getState().notices.map((n: any) => n.text); };
const named = (client: Client) => {
  client.use();
  return client.app.transferMonitor.getState().journal.filter((entry: any) => /cannot be read/.test(entry.text)).length;
};
const conflicts = (client: Client) => { client.use(); return client.app.engine.listConflicts(); };

describe("an object that cannot be read", () => {
  it("first connect: the rest is synced, it is named once, and it follows when it can be read", async () => {
    const { a, b, bad } = await pair(false);
    bad.broken = true;
    await connect(a); await connect(b); await all(a, b);
    expect(a.app.state.status).toBe("idle");
    expect(Object.keys(b.view().items)).toHaveLength(3);
    expect(notices(a).join()).toMatch(/cannot be read.*item T1/);
    expect(named(a)).toBe(1);
    await a.stop(); await a.start(); await all(a, b);
    expect(notices(a)).toHaveLength(1);
    bad.broken = false;
    await all(a, b);
    expect(notices(a)).toEqual([]);
    expect(b.view()).toEqual(a.view());
    expect(await conflicts(b)).toEqual([]);
  });

  it("edits on both sides meanwhile are merged, also after a restart", async () => {
    const { a, b, items, bad } = await pair();
    bad.d.fields.title = "from A"; bad.saved.fields.title = "from A"; bad.broken = true;
    a.use(); await a.notify("modify", "item", [bad.id], {});
    await change(b, b.item(bad.key), o => o.setField("date", "2005"));
    await change(b, b.item(items[2].key), o => o.setField("title", "other"));
    await all(b, a);
    expect(items[2].saved.fields.title).toBe("other");
    expect(bad.saved.fields.date).toBe("2000");
    await a.stop(); await a.start();
    bad.broken = false;
    await all(a, b);
    for (const client of [a, b]) expect(client.item(bad.key).saved.fields).toMatchObject({ title: "from A", date: "2005" });
    expect(await conflicts(a)).toEqual([]);
  });

  it("is never deleted because of it, and a deletion elsewhere waits", async () => {
    const { a, b, bad } = await pair();
    bad.broken = true;
    await change(b, b.item(bad.key), o => { o.deleted = true; });
    await all(b, a);
    expect(a.item(bad.key).saved.deleted).toBe(false);
    expect(a.erased).toEqual([]);
    bad.broken = false;
    await all(a, b);
    expect(a.item(bad.key).saved.deleted).toBe(true);
  });

  it("one that the user erases goes to the Trash elsewhere, or is a conflict if it was edited there", async () => {
    for (const edited of [false, true]) {
      const { a, b, bad } = await pair();
      bad.broken = true;
      if (edited) await change(b, b.item(bad.key), o => o.setField("title", "x"));
      await all(b, a);
      a.use(); await bad.eraseTx();
      await all(a, b);
      expect(notices(a).join()).not.toMatch(/cannot be read/);
      expect(b.item(bad.key).saved.deleted).toBe(!edited);
      expect(await conflicts(b)).toHaveLength(edited ? 1 : 0);
    }
  });

  it("Force goes on; Push, which replaces the cloud data, is refused", async () => {
    const { cloud, a, b, items, bad } = await pair(false);
    bad.broken = true;
    await connect(a);
    a.use();
    expect(await a.app.engine.forceFullSync()).not.toMatch(/error/);
    const before = new Map(cloud.files);
    expect((await a.app.engine.planPush()).blockers.join()).toMatch(/cannot be read/);
    await expect(a.app.engine.pushToCloud()).rejects.toThrow(/cannot be read/);
    expect(cloud.files).toEqual(before);
    bad.broken = false;
    expect((await a.app.engine.planPush()).blockers).toEqual([]);
    await connect(b); await all(a, b);
    expect(Object.keys(b.view().items)).toHaveLength(items.length);
  });

  it("a collection", async () => {
    const { a, b } = await pair();
    const collection = await newCollection(a, "C");
    await all(a, b);
    collection.broken = true;
    await change(b, b.collection(collection.key), o => { o.name = "renamed"; });
    await all(b, a);
    expect(notices(a).join()).toMatch(/collection C/);
    collection.broken = false;
    await all(a, b);
    expect(collection.saved.name).toBe("renamed");
  });
});
