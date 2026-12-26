import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync } from "../world/world";
import { OLD_VERSIONS, oldVersion } from "../world/legacy";

afterEach(restoreClock);

/** Everything the old version understands. */
function common(client: Client): any {
  const { items, collections } = client.view();
  for (const item of Object.values(items)) {
    delete item.relations;
    item.creators = item.creators.map((c: string) => c.replace(/\/\d$/, "")); // it loses the single-field mark
  }
  return { items, collections };
}

for (const tag of OLD_VERSIONS) {
  const source = oldVersion(tag);
  const setUp = async (): Promise<{ cloud: Cloud; old: Client; now: Client }> => {
    const cloud = new Cloud();
    const old = new Client("O", cloud, source!), now = new Client("N", cloud);
    old.files = now.files = true;
    await old.start();
    await now.start();
    return { cloud, old, now };
  };
  const rounds = async (...clients: Client[]) => {
    for (let i = 0; i < 3; i++) for (const client of clients) expect(await sync(client)).toBe(true);
  };

  describe.skipIf(!source)(`together with ${tag}`, () => {
    for (const first of ["old", "now"] as const) {
      it(`shares a library, ${first} version first`, async () => {
        const world = await setUp();
        const { old, now } = world;
        const a = world[first], b = first === "old" ? now : old;
        const top = await newCollection(a, "Top");
        // What is inside another collection when an old version connects is never sent by it.
        const sub = first === "now" ? await newCollection(a, "Sub", top.key) : top;
        const paper = await newItem(a, "journalArticle", i => {
          i.setField("title", "T"); i.setCreators([{ firstName: "J", lastName: "Doe", creatorType: "author" }]);
          i.setTags([{ tag: "x" }]); i.setCollections([sub.id]);
        });
        await newItem(a, "note", i => { i.parentKey = paper.key; i.setNote("<p>n</p>"); });
        await newItem(a, "attachment", i => {
          i.parentKey = paper.key; i.attachmentLinkMode = 0; i.attachmentPath = "storage:a.pdf"; i.attachmentContentType = "application/pdf";
        });
        await connect(a);
        await connect(b);
        expect(common(b)).toEqual(common(a));
        await rounds(a, b);
        expect(common(b)).toEqual(common(a));

        // In both directions.
        await change(a, paper, i => i.setField("title", "changed on a"));
        await rounds(a, b);
        expect(b.view().items[paper.key].title).toBe("changed on a");
        await change(b, b.item(paper.key), i => { i.setField("title", "changed on b"); i.setField("date", "2001"); i.setTags([{ tag: "x" }, { tag: "y" }]); });
        const added = await newItem(b, "book", i => i.setField("title", "new"));
        await rounds(b, a);
        expect(common(a)).toEqual(common(b));
        expect(a.view().items[paper.key]).toMatchObject({ title: "changed on b", date: "2001", tags: ["x/0", "y/0"] });
        expect(a.view().items[added.key].title).toBe("new");
        await change(a, paper, i => i.setTags([]));
        await rounds(a, b);
        expect(now.erased).toEqual([]);
        now.use();
        expect(await now.app.engine.listConflicts()).toEqual([]);
      });
    }

    it("a deletion there only moves things to the Trash here", async () => {
      const { old, now } = await setUp();
      const paper = await newItem(old, "book", i => i.setField("title", "T"));
      await newItem(old, "note", i => { i.parentKey = paper.key; i.setNote("n"); });
      await connect(old); await connect(now);
      old.use();
      await paper.eraseTx();
      await rounds(old, now);
      expect(now.view().trash).toContain(paper.key);
      expect(now.erased).toEqual([]);
      expect(now.view().items).toEqual({});
      // It has no trashed state: a restore here brings it back there.
      await change(now, now.item(paper.key), i => { i.deleted = false; });
      await rounds(now, old);
      expect(old.view().items[paper.key]?.title).toBe("T");
    });

    it("edits of different values are merged and reach the old version", async () => {
      const { old, now } = await setUp();
      const paper = await newItem(old, "journalArticle", i => i.setField("title", "T"));
      await connect(old); await connect(now);
      await rounds(old, now);
      await change(old, paper, i => i.setField("date", "2001"));
      await change(now, now.item(paper.key), i => i.setField("volume", "77"));
      await rounds(old, now);
      for (const client of [old, now]) expect(client.view().items[paper.key]).toMatchObject({ date: "2001", volume: "77" });
    });

    it("edits of the same value: both versions are kept here", async () => {
      const { old, now } = await setUp();
      const paper = await newItem(old, "journalArticle", i => i.setField("title", "T"));
      await connect(old); await connect(now);
      await rounds(old, now);
      await change(old, paper, i => i.setField("title", "theirs"));
      await change(now, now.item(paper.key), i => i.setField("title", "mine"));
      await rounds(old, now);
      now.use();
      const [conflict] = await now.app.engine.listConflicts();
      expect(conflict?.fields[0]).toMatchObject({ local: "mine", remote: "theirs" });
      await now.app.engine.resolveConflict(conflict.id, "remote");
      await rounds(now, old);
      expect(common(old)).toEqual(common(now));
      expect(old.view().items[paper.key].title).toBe("theirs");
    });

    it("Push here reaches the old version, including edits of what it already has", async () => {
      const { old, now } = await setUp();
      const paper = await newItem(old, "book", i => i.setField("title", "T"));
      await connect(old); await connect(now);
      await rounds(old, now);
      await change(now, now.item(paper.key), i => i.setField("title", "edited, then pushed"));
      await newItem(now, "book", i => i.setField("title", "new"));
      now.use();
      await now.app.engine.pushToCloud();
      await rounds(old, now);
      expect(common(old)).toEqual(common(now));
      expect(old.view().items[paper.key].title).toBe("edited, then pushed");
    });
  });
}
