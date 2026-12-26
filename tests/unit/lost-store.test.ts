import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";
import { oldVersion } from "../world/legacy";

/** G-16: zotcloud.sqlite is gone, and with it the list of what is still unsent. */
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
afterEach(restoreClock);

const all = async (...clients: Client[]) => { for (let n = 0; n < 3; n++) for (const client of clients) await sync(client); };
const pair = async (source = "") => {
  const cloud = new Cloud();
  if (source) cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
  const a = new Client("A", cloud, source), b = new Client("B", cloud);
  await a.start(); await b.start();
  const items: any[] = [];
  for (let i = 0; i < 6; i++) {
    items.push(await newItem(a, "journalArticle", o => { o.setField("title", `T${i}`); o.setField("date", "2000"); o.setTags([{ tag: "x" }]); }));
  }
  await connect(a); await connect(b); await all(a, b);
  return { cloud, a, b, items };
};
const lose = async (client: Client) => {
  await client.stop();
  client.syncDB = new DatabaseSync(":memory:");
  await client.start();
};
const conflicts = async (client: Client) => {
  client.use();
  return (await client.app.engine.listConflicts()).map((c: any) => [c.entityKey, c.fields.map((f: any) => f.name)]);
};
const idle = (client: Client) => { client.use(); return client.app.state.status; };

describe("zotcloud.sqlite is lost", () => {
  it("unsent work is sent or asked about, never dropped; an unsent erasure comes back", async () => {
    const { a, b, items } = await pair();
    await change(b, b.item(items[4].key), i => i.setField("title", "T4 from B"));
    await sync(b);
    await change(a, items[0], i => i.setField("title", "offline edit"));
    await change(a, items[1], i => { i.deleted = true; });
    await change(a, items[2], i => i.setTags([{ tag: "x" }, { tag: "new" }]));
    const added = await newItem(a, "book", i => i.setField("title", "offline new"));
    a.use(); await items[5].eraseTx();
    await a.app.replica.settled();
    await lose(a);
    await all(a, b);
    expect(a.app.transferMonitor.getState().notices.map((n: any) => n.text).join()).toMatch(/rebuilt/);

    // B never saw them: they are there now, or both computers ask.
    expect(b.view().items[added.key].title).toBe("offline new");
    expect(b.view().items[items[2].key].tags).toEqual(["new/0", "x/0"]);
    expect(b.view().trash).toEqual([items[1].key]);
    const open = [[items[0].key, ["f:title"]]];
    expect((await conflicts(a)).sort()).toEqual(open);
    expect((await conflicts(b)).sort()).toEqual(open);
    expect([idle(a), idle(b)]).toEqual(["conflict", "conflict"]);
    expect(a.item(items[0].key).saved.fields.title).toBe("offline edit");
    // What B had changed is taken over without asking.
    expect(a.view().items[items[4].key].title).toBe("T4 from B");
    // Absence is no deletion.
    expect(a.view().items[items[5].key]).toBeDefined();
    expect(b.view().items[items[5].key]).toBeDefined();
    expect(b.erased).toEqual([]);

    a.use();
    for (const c of await a.app.engine.listConflicts()) await a.app.engine.resolveConflict(c.id, "local");
    await all(a, b);
    expect(b.view()).toEqual(a.view());
    expect([idle(a), idle(b)]).toEqual(["idle", "idle"]);
  });

  it("with nothing unsent it changes nothing and asks nothing", async () => {
    const { a, b, items } = await pair();
    await change(b, b.item(items[1].key), i => i.setField("title", "edited"));
    b.use(); await b.item(items[3].key).eraseTx();
    await all(b, a);
    const before = [a.view(), b.view()];
    await lose(a);
    await all(a, b);
    expect([a.view(), b.view()]).toEqual(before);
    expect(await conflicts(a)).toEqual([]); expect(await conflicts(b)).toEqual([]);
  });

  for (const compacted of [false, true]) it(`a value set back to an earlier one, a cleared field and a restored item are asked about as well${compacted ? ", also after the other computer wrote a new snapshot" : ""}`, async () => {
    const { a, b, items } = await pair();
    const at = (i: number) => b.item(items[i].key);
    await change(b, at(0), i => i.setField("title", "second"));
    await change(b, at(1), i => { i.deleted = true; });
    await change(b, at(3), i => i.setField("title", "third"));
    await all(b, a);
    await change(a, items[0], i => i.setField("title", "T0"));
    await change(a, items[1], i => { i.deleted = false; });
    await change(a, items[2], i => i.setField("date", ""));
    // B goes on: this one is new to A, and not a question.
    await change(b, at(3), i => i.setField("title", "fourth"));
    await sync(b);
    if (compacted) {
      b.use(); await b.app.engine.forceFullSync();
      const kept = [...b.cloud.files.keys()].filter(path => /changelog\/dev-B/.test(path));
      expect(kept).toEqual([]);
    }
    await lose(a);
    await all(a, b);
    const open = [[items[0].key, ["f:title"]], [items[1].key, ["deleted"]], [items[2].key, ["f:date"]]];
    expect((await conflicts(a)).sort()).toEqual(open);
    expect((await conflicts(b)).sort()).toEqual(open);
    expect(a.item(items[0].key).saved.fields.title).toBe("T0");
    expect(a.item(items[1].key).saved.deleted).toBe(false);
    expect(a.item(items[2].key).saved.fields.date).toBeUndefined();
    expect(a.item(items[3].key).saved.fields.title).toBe("fourth");
  });

  it("a library from an old backup does not overwrite what this computer had sent since", async () => {
    const { a, b, items } = await pair();
    await change(a, items[0], i => i.setField("title", "sent before the restore"));
    await change(b, b.item(items[1].key), i => i.setField("title", "from B"));
    await all(a, b); await sync(a);
    await a.stop();
    for (const i of [0, 1]) items[i].saved.fields.title = `T${i}`;
    a.syncDB = new DatabaseSync(":memory:");
    await a.start();
    await all(a, b);
    expect([0, 1].map(i => b.item(items[i].key).saved.fields.title)).toEqual(["sent before the restore", "from B"]);
    expect((await conflicts(a)).sort()).toEqual([0, 1].map(i => [items[i].key, ["f:title"]]));
  });

  it("Force right after the loss compares as well", async () => {
    const { a, b, items } = await pair();
    await change(a, items[0], i => i.setField("title", "offline edit"));
    await lose(a);
    a.use(); await a.app.engine.forceFullSync();
    await all(b, a);
    expect(await conflicts(a)).toEqual([[items[0].key, ["f:title"]]]);
    expect(await conflicts(b)).toEqual([[items[0].key, ["f:title"]]]);
  });

  it.skipIf(!oldVersion("v0.1.11"))("also when only an old version had written the cloud, and its old change log is still there", async () => {
    const { a, b, items } = await pair(oldVersion("v0.1.11")!);
    a.source = "";
    await a.start();
    await all(a, b);
    await change(a, items[0], i => i.setField("title", "offline edit"));
    await lose(a);
    await all(a, b);
    expect(a.item(items[0].key).saved.fields.title).toBe("offline edit");
    const asked = await conflicts(b);
    expect(asked.length || b.view().items[items[0].key].title === "offline edit").toBeTruthy();
    expect(await conflicts(a)).toEqual(asked);
  });
});
