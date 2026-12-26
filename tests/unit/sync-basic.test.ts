import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync } from "../world/world";

afterEach(restoreClock);

export async function pair(names = ["A", "B"]): Promise<{ cloud: Cloud; clients: Client[] }> {
  const cloud = new Cloud();
  const clients = names.map(name => new Client(name, cloud));
  for (const client of clients) await client.start();
  return { cloud, clients };
}

describe("two computers", () => {
  it("share everything after joining, in both directions", async () => {
    const { clients: [a, b] } = await pair();
    const collection = await newCollection(a, "Thesis");
    const parent = await newItem(a, "journalArticle", i => {
      i.setField("title", "One"); i.setCreators([{ lastName: "WHO", fieldMode: 1, creatorType: "author" }]);
      i.setTags([{ tag: "x" }, { tag: "auto", type: 1 }]); i.setCollections([collection.id]);
    });
    await newItem(a, "note", i => { i.parentKey = parent.key; i.setNote("<p>n</p>"); });
    const own = await newItem(b, "book", i => i.setField("title", "Only on B"));
    await connect(a);
    await connect(b);
    expect(b.view().items[parent.key].title).toBe("One");
    await sync(a);
    expect(a.view().items[own.key].title).toBe("Only on B");
    expect(a.view()).toEqual(b.view());
    expect(await a.app.engine.listConflicts()).toEqual([]);
    // Nothing more to say.
    const { log } = a.cloud;
    log.length = 0;
    await sync(a); await sync(b); await sync(a);
    expect(log.filter(line => / PUT /.test(line))).toEqual([]);
  });

  it("merge different fields, keep both versions of the same field", async () => {
    const { clients: [a, b] } = await pair();
    const item = await newItem(a, "journalArticle", i => { i.setField("title", "T"); i.setField("date", "2000"); });
    await connect(a); await connect(b);
    await change(a, item, i => { i.setField("title", "from A"); i.setField("volume", "1"); });
    await change(b, b.item(item.key), i => { i.setField("title", "from B"); i.setField("date", "2001"); });
    await sync(a); await sync(b); await sync(a);
    expect(a.view().items[item.key]).toMatchObject({ title: "from A", volume: "1", date: "2001" });
    expect(b.view().items[item.key]).toMatchObject({ title: "from B", volume: "1", date: "2001" });
    a.use();
    const [conflict] = await a.app.engine.listConflicts();
    expect(conflict).toMatchObject({
      title: "from A", kind: "edit", canKeepBoth: true,
      local: { deviceName: "Computer A" }, remote: { deviceName: "Computer B" },
      fields: [{ name: "f:title", label: "title", local: "from A", remote: "from B" }],
    });
    expect(a.app.state.conflictCount).toBe(1);

    await a.app.engine.resolveConflict(conflict.id, "remote");
    await sync(a); await sync(b);
    expect(a.view()).toEqual(b.view());
    expect(a.view().items[item.key].title).toBe("from B");
    b.use();
    expect(await b.app.engine.listConflicts()).toEqual([]);

    a.use();
    const [done] = await a.app.engine.listConflicts({ resolved: true });
    await a.app.engine.restoreFromConflict(done.id);
    await sync(a); await sync(b);
    expect(b.view().items[item.key].title).toBe("from A");
  });

  it("keep both as a copy", async () => {
    const { clients: [a, b] } = await pair();
    const item = await newItem(a, "book", i => i.setField("title", "T"));
    await connect(a); await connect(b);
    await change(a, item, i => i.setField("title", "from A"));
    await change(b, b.item(item.key), i => i.setField("title", "from B"));
    await sync(a); await sync(b); await sync(a);
    a.use();
    const [conflict] = await a.app.engine.listConflicts();
    await a.app.engine.resolveConflict(conflict.id, "both");
    await sync(a); await sync(b);
    expect(a.view()).toEqual(b.view());
    expect(Object.values(b.view().items).map((i: any) => i.title).sort()).toEqual(["from A", "from B"]);
  });
});
