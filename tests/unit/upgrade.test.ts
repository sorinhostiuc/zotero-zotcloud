import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync } from "../world/world";
import { OLD_VERSIONS, oldVersion } from "../world/legacy";

/**
 * First start of this version on a profile that an old version really synced:
 * its engine runs from its git tag, then the same profile is started with ours.
 */
afterEach(restoreClock);

for (const tag of OLD_VERSIONS) describe.skipIf(!oldVersion(tag))(`upgrade from ${tag}`, () => {
  const upgrade = async (client: Client) => {
    client.source = "";
    await client.start();
    await client.app.replica.init();
  };
  const puts = (cloud: Cloud) => cloud.log.filter(line => / (PUT|DELETE|MOVE) /.test(line));
  const quiet = async (client: Client) => {
    client.use();
    expect(await client.app.engine.listConflicts()).toEqual([]);
    expect(await client.app.engine.listConflicts({ resolved: true })).toEqual([]);
    expect(client.erased).toEqual([]);
  };

  /** Two computers with a history of edits, deletions and replays. */
  const history = async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud, oldVersion(tag)!), b = new Client("B", cloud, oldVersion(tag)!);
    a.files = b.files = true;
    await a.start(); await b.start();
    const collection = await newCollection(a, "Thesis");
    const items: any[] = [];
    for (let i = 0; i < 12; i++) {
      items.push(await newItem(a, "journalArticle", o => {
        o.setField("title", `T${i}`); o.setField("date", "2000"); o.setTags([{ tag: "x" }]);
        o.setCollections(i % 2 ? [collection.id] : []);
        o.setCreators([{ lastName: "WHO", fieldMode: 1, creatorType: "author" }]);
      }));
    }
    await newItem(a, "note", i => { i.parentKey = items[0].key; i.setNote("n"); });
    // It cannot join a folder without a list of files (A-20).
    cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
    await connect(a); await connect(b);
    // Not before: with a linked file in the snapshot nobody can join (A-05).
    await newItem(a, "attachment", i => {
      i.parentKey = items[0].key; i.attachmentLinkMode = 2; i.attachmentPath = "/home/a/linked.pdf"; i.setField("title", "L");
    });
    for (let i = 0; i < 5; i++) {
      await change(a, items[i], o => o.setField("title", `T${i} edited`));
      await sync(a); await sync(b);
      await change(b, b.item(items[i + 5].key), o => o.setField("volume", String(i)));
      await sync(b); await sync(a);
    }
    a.use(); await items[11].eraseTx();
    await sync(a); await sync(b); await sync(a); await sync(b);
    a.erased.length = b.erased.length = 0;
    return { cloud, a, b, items };
  };

  it("sends the subcollections the old version never sent, and nothing else", async () => {
    const cloud = new Cloud();
    cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
    const a = new Client("A", cloud, oldVersion(tag)!), b = new Client("B", cloud, oldVersion(tag)!);
    await a.start(); await b.start();
    const top = await newCollection(a, "Top"), sub = await newCollection(a, "Sub", top.key);
    const inner = await newCollection(a, "Inner", sub.key);
    const item = await newItem(a, "book", i => { i.setField("title", "T"); i.setCollections([sub.id]); });
    await connect(a); await connect(b); await sync(a); await sync(b);
    const later = await newCollection(a, "Later", top.key);
    await sync(a); await sync(b);
    expect(Object.values(b.view().collections).map((c: any) => c.name).sort()).toEqual(["Later", "Top"]);

    await upgrade(a); await upgrade(b);
    cloud.log.length = 0;
    await sync(a); await sync(b); await sync(a); await sync(b);
    const sent = puts(cloud).filter(line => /\/changelog\//.test(line));
    expect(sent).toHaveLength(1);
    expect(cloud.json(sent[0].split(" ").pop()!).map((e: any) => e.entityKey).sort()).toEqual([sub.key, inner.key].sort());
    expect(b.view().collections[inner.key]).toMatchObject({ name: "Inner", parent: sub.key });
    expect(b.view().collections[later.key]).toMatchObject({ name: "Later", parent: top.key });
    // Which items are in it follows with their next edit, or with Force on this computer.
    await change(a, a.item(item.key), i => i.setField("date", "2001"));
    await sync(a); await sync(b);
    expect(b.view().items[item.key]).toMatchObject({ date: "2001", collections: [sub.key] });
    await quiet(a); await quiet(b);
  });

  it("applies a change of the same millisecond as one that was applied before", async () => {
    const event = (counter: number, type: string, title: string) => JSON.stringify([{
      id: `e${counter}`, deviceId: "x", timestamp: 100, vectorClock: { x: counter }, type,
      entityType: "item", entityKey: "FROMX000", libraryID: 1, data: { fields: { itemType: "book", title }, creators: [], tags: [], collections: [] },
    }]);
    const cloud = new Cloud();
    const a = new Client("A", cloud, oldVersion(tag)!);
    await a.start();
    await connect(a);
    const manifest = "/ZotCloud/manifest.json";
    const publish = (counter: number, name: string, data: string) => {
      cloud.put(`/ZotCloud/changelog/x/${name}`, data);
      const now = cloud.json(manifest);
      cloud.put(manifest, JSON.stringify({ ...now, devices: { ...now.devices, x: { name: "X" } }, vectorClock: { ...now.vectorClock, x: counter } }));
    };
    publish(1, "1790009999999-zzz.json", event(1, "add", "first"));
    await sync(a);
    expect(a.item("FROMX000").saved.fields.title).toBe("first");
    publish(2, "1790009999999-aaa.json", event(2, "modify", "second"));
    await upgrade(a);
    await sync(a);
    expect(a.item("FROMX000").saved.fields.title).toBe("second");
  });

  it("changes nothing: no conflicts, no replay, no upload, nothing erased", async () => {
    const { cloud, a, b } = await history();
    const before = a.view();
    await upgrade(a);
    expect(a.view()).toEqual(before);
    cloud.log.length = 0;
    for (let i = 0; i < 3; i++) expect(await sync(a)).toBe(true);
    expect(a.view()).toEqual(before);
    // Only its entry in manifest.json may be brought up to date.
    expect(puts(cloud).filter(line => !line.endsWith("/manifest.json"))).toEqual([]);
    await quiet(a);

    // The other one is upgraded later.
    const other = b.view();
    await upgrade(b);
    cloud.log.length = 0;
    for (let i = 0; i < 2; i++) for (const client of [b, a]) expect(await sync(client)).toBe(true);
    expect(b.view()).toEqual(other);
    expect(puts(cloud).filter(line => !line.endsWith("/manifest.json"))).toEqual([]);
    await quiet(a); await quiet(b);
  });

  it("sends edits and deletions that were still waiting, and only those", async () => {
    const { cloud, a, b, items } = await history();
    await change(a, items[1], o => o.setField("title", "offline edit"));
    a.use(); await items[2].eraseTx();
    a.erased.length = 0;
    const added = await newItem(a, "book", o => o.setField("title", "offline new"));
    await change(b, b.item(items[1].key), o => o.setField("date", "2024"));
    await sync(b);
    await upgrade(a);
    cloud.log.length = 0;
    await sync(a);
    const [file, ...more] = cloud.log.filter(line => / PUT .*changelog/.test(line));
    expect(more).toEqual([]);
    const sent = cloud.json(file.split(" ")[2]).map((e: any) => e.entityKey).sort();
    expect(sent).toEqual([items[1].key, items[2].key, added.key].sort());
    expect(a.view().items[items[1].key]).toMatchObject({ title: "offline edit", date: "2024" });

    await sync(b); await sync(a);
    expect(b.view().items[items[1].key]).toMatchObject({ title: "offline edit", date: "2024" });
    expect(b.view().items[items[2].key]).toBeUndefined();
    expect(b.view().items[added.key].title).toBe("offline new");
    await quiet(a);
  });

  it("an offline edit against a newer remote edit of the same field is a conflict, not a loss", async () => {
    const { a, b, items } = await history();
    await change(a, items[1], o => o.setField("title", "from A"));
    await change(b, b.item(items[1].key), o => o.setField("title", "from B"));
    await sync(b);
    await upgrade(a);
    await sync(a);
    expect(a.view().items[items[1].key].title).toBe("from A");
    const conflicts = await a.app.engine.listConflicts();
    expect(conflicts.map((c: any) => c.fields.map((f: any) => [f.name, f.local, f.remote]))).toEqual([[["f:title", "from A", "from B"]]]);
  });

  it("libraries that had drifted apart stay as they are until something is edited", async () => {
    const { a, b, items } = await history();
    // What A-01, A-11 and A-14 left behind: different values nobody will send again.
    a.use(); items[3].setField("title", "only here"); await items[3].saveTx({ skipNotifier: true });
    await upgrade(a); await upgrade(b);
    for (const client of [a, b, a, b]) expect(await sync(client)).toBe(true);
    expect(a.view().items[items[3].key].title).toBe("only here");
    expect(b.view().items[items[3].key].title).toBe("T3 edited");
    await quiet(b);
    await change(a, items[3], o => o.setField("title", "edited after the upgrade"));
    await sync(a); await sync(b);
    // B holds a value A never had, so the user is asked instead of losing one.
    b.use();
    const conflicts = await b.app.engine.listConflicts();
    expect(conflicts.map((c: any) => c.fields.map((f: any) => [f.name, f.local, f.remote])))
      .toEqual([[["f:title", "T3 edited", "edited after the upgrade"]]]);
  });

  it("a crash during the first start, or between any two requests of the first sync, changes nothing", async () => {
    for (let point = 0; point < 40; point += 3) {
      const { a, items } = await history();
      await change(a, items[1], o => o.setField("title", "offline edit"));
      const before = a.view();
      a.source = "";
      await a.start();
      a.crashIn = point * 4;
      await a.app.replica.init().catch(() => {});
      await sync(a);
      await a.start();
      expect(await sync(a)).toBe(true);
      expect(a.view()).toEqual(before);
      await quiet(a);
    }
  });

  it("going back to the old version and forward again keeps the edits made there", async () => {
    const { a, b, items } = await history();
    await upgrade(a);
    await sync(a);
    a.source = oldVersion(tag)!;
    await a.start();
    await change(a, items[1], o => o.setField("title", "edited with the old version"));
    await upgrade(a);
    for (const client of [a, b, a, b]) await sync(client);
    expect(b.view().items[items[1].key].title).toBe("edited with the old version");
    expect(a.view().items[items[1].key].title).toBe("edited with the old version");
    await quiet(a);
  });
});
