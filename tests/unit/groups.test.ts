import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, restoreClock, sync } from "../world/world";
import { OLD_VERSIONS, oldVersion } from "../world/legacy";

/** G-18: the items of a group are on both computers before ZotCloud: from zotero.org. */
afterEach(restoreClock);

const all = async (...clients: Client[]) => { for (let n = 0; n < 3; n++) for (const client of clients) expect(await sync(client)).toBe(true); };
const fromZotero = async (client: Client, libraryID: number, key: string, fields: Record<string, string>) => {
  client.use();
  const item = new client.zotero.Item("journalArticle");
  item.libraryID = libraryID; item.key = key;
  await item.loadPrimaryData();
  for (const [name, value] of Object.entries(fields)) item.setField(name, value);
  item.setTags([{ tag: "x" }]);
  await item.saveTx({ skipNotifier: true });
  return item;
};
const pair = async (theirs: Record<string, string> = {}, source = "") => {
  const cloud = new Cloud();
  if (source) cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
  const a = new Client("A", cloud, source), b = new Client("B", cloud);
  a.groups.set(5, 42); b.groups.set(7, 42);
  await a.start(); await b.start();
  const ours = { title: "G", date: "1999", volume: "1" };
  const ga = await fromZotero(a, 5, "GRPITEM1", ours), gb = await fromZotero(b, 7, "GRPITEM1", { ...ours, ...theirs });
  await connect(a); await connect(b); await all(a, b);
  return { cloud, a, b, ga, gb };
};
const changeFiles = (cloud: Cloud) => [...cloud.files.keys()].filter(path => /changelog/.test(path));
const conflicts = async (client: Client, resolved = false) => { client.use(); return client.app.engine.listConflicts({ resolved }); };

describe("a group that is on both computers", () => {
  it("is not sent, and different fields edited on two computers are merged", async () => {
    const { cloud, a, b, ga, gb } = await pair();
    expect(changeFiles(cloud)).toEqual([]);
    await change(b, gb, i => i.setField("date", "2001"));
    await change(a, ga, i => i.setField("title", "A's title"));
    await all(a, b);
    for (const item of [ga, gb]) expect(item.saved.fields).toEqual({ title: "A's title", date: "2001", volume: "1" });
    expect(await conflicts(a)).toEqual([]); expect(await conflicts(b)).toEqual([]);
    expect(await conflicts(b, true)).toEqual([]);
    await change(a, ga, i => { i.deleted = true; });
    await all(a, b);
    expect(gb.saved.deleted).toBe(true);
    await change(a, ga, i => { i.deleted = false; });
    await all(a, b);
    expect(gb.saved.deleted).toBe(false);
  });

  it("copies that differ: an edit replaces an unedited value and archives it, the rest is left to zotero.org", async () => {
    const { cloud, a, b, ga, gb } = await pair({ title: "older title", volume: "0" });
    await change(b, gb, i => i.setField("date", "2001"));
    await change(a, ga, i => i.setField("title", "A's title"));
    await all(a, b);
    expect(ga.saved.fields).toEqual({ title: "A's title", date: "2001", volume: "1" });
    expect(gb.saved.fields).toEqual({ title: "A's title", date: "2001", volume: "0" });
    expect(await conflicts(a)).toEqual([]); expect(await conflicts(b)).toEqual([]);
    expect((await conflicts(b, true)).map((c: any) => c.localVersion["f:title"])).toEqual(["older title"]);
    // And it stays quiet.
    const files = changeFiles(cloud).length;
    await all(a, b);
    expect(changeFiles(cloud)).toHaveLength(files);
  });

  it("the same field edited on both is still a conflict", async () => {
    const { a, b, ga, gb } = await pair();
    await change(b, gb, i => i.setField("title", "B's title"));
    await change(a, ga, i => i.setField("title", "A's title"));
    await all(a, b);
    expect([ga.saved.fields.title, gb.saved.fields.title]).toEqual(["A's title", "B's title"]);
    expect(await conflicts(a)).toHaveLength(1); expect(await conflicts(b)).toHaveLength(1);
  });

  it("a read-only group is neither read nor changed", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud);
    a.groups.set(5, 42); a.readOnly.add(5);
    await a.start();
    await fromZotero(a, 5, "GRPITEM1", { title: "G" });
    await connect(a);
    a.use();
    expect(await a.app.replica.store.allIds()).toEqual([]);
  });

  for (const tag of OLD_VERSIONS) it.skipIf(!oldVersion(tag))(`an edit that ${tag} had not sent is sent after the upgrade`, async () => {
    const { a, b, ga, gb } = await pair({}, oldVersion(tag)!);
    await change(a, ga, i => i.setField("title", "unsent"));
    a.source = "";
    await a.start();
    await all(a, b);
    expect(gb.saved.fields.title).toBe("unsent");
    await change(b, gb, i => i.setField("date", "2001"));
    await all(a, b);
    expect(ga.saved.fields).toEqual({ title: "unsent", date: "2001", volume: "1" });
    expect(await conflicts(a)).toEqual([]); expect(await conflicts(b)).toEqual([]);
  });
});
