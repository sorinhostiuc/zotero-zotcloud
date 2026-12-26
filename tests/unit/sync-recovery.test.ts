import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";

afterEach(restoreClock);

const F = "/ZotCloud";
let counter = 0;
const event = (key: string, entityType = "item", data: any = {}, more: any = {}) => ({
  id: `e${++counter}`, deviceId: "peer", timestamp: 10 + counter, vectorClock: { peer: 10 },
  type: "add", entityType, entityKey: key, libraryID: 1,
  data: entityType === "collection" ? { fields: { name: key, ...data } } : { fields: { itemType: "book", title: key }, ...data }, ...more,
});
const keys = (client: Client) => Object.keys(client.view().items).sort();

let cloud: Cloud;
let client: Client;

/** A folder written by 0.1.11, whose device is "peer". */
function folder(files: Record<string, any>) {
  cloud.put(`${F}/manifest.json`, JSON.stringify({ vectorClock: { peer: 10 }, devices: { peer: { name: "Old" } } }));
  for (const [path, data] of Object.entries(files)) cloud.put(`${F}/${path}`, JSON.stringify(data));
}
const snapshot = (events: any[], owner = "peer", time = 100) => ({
  [`snapshots/${time}.json`]: events, [`snapshots/${time}.meta.json`]: { deviceId: owner, timestamp: time },
});

beforeEach(async () => {
  cloud = new Cloud();
  client = new Client("A", cloud);
  await client.start();
});

describe("recovery from a snapshot of an old version", () => {
  it("creates parents and collections first, once", async () => {
    folder(snapshot([
      event("CHILD000", "item", { fields: { itemType: "note" }, parentKey: "PARENT00", noteContent: "n" }),
      event("PARENT00", "item", { collections: ["NESTED00"] }),
      event("NESTED00", "collection", { parentKey: "ROOT0000" }), event("ROOT0000", "collection")]));
    await connect(client);
    expect(client.view().items.CHILD000.parent).toBe("PARENT00");
    expect(client.view().items.PARENT00.collections).toEqual(["NESTED00"]);
    expect(client.view().collections.NESTED00.parent).toBe("ROOT0000");
    const before = client.nextID;
    cloud.log.length = 0;
    expect(await sync(client)).toBe(true);
    expect(client.nextID).toBe(before);
    expect(cloud.log.filter(line => /snapshots\/100/.test(line))).toEqual([]);
  });

  it("keeps existing edits and local deletions when filling gaps", async () => {
    folder({});
    await connect(client);
    const edited = await newItem(client, "book", i => { i.key = "EDITED00"; i._loaded = true; i.setField("title", "mine"); });
    const deleted = await newItem(client, "book", i => { i.key = "DELETED0"; i._loaded = true; i.setField("title", "gone"); });
    client.use();
    await deleted.eraseTx();
    folder(snapshot([event(edited.key), event(deleted.key), event("NEWITEM0")]));
    expect(await sync(client)).toBe(true);
    expect(keys(client)).toEqual(["EDITED00", "NEWITEM0"]);
    expect(client.view().items.EDITED00.title).toBe("mine");
  });

  it("cuts a cycle instead of refusing everything", async () => {
    folder(snapshot([event("AAAAAAAA", "collection", { parentKey: "BBBBBBBB" }),
      event("BBBBBBBB", "collection", { parentKey: "AAAAAAAA" }), event("ITEM0000")]));
    await connect(client);
    expect(keys(client)).toEqual(["ITEM0000"]);
    expect(Object.keys(client.view().collections)).toHaveLength(2);
  });
});

describe("what fails is tried again and never called a success", () => {
  it("an item Zotero refuses does not hold up the others, and comes later (A-05)", async () => {
    folder({ "changelog/peer/200-a.json": [event("REFUSED0"), event("FINE0000")] });
    const save = client.zotero.Item.prototype.saveTx;
    client.zotero.Item.prototype.saveTx = function (options: any) {
      if (this.key === "REFUSED0") throw new Error("not now");
      return save.call(this, options);
    };
    await connect(client);
    expect(keys(client)).toEqual(["FINE0000"]);
    expect(client.app.transferMonitor.getState().notices.some((n: any) => /could not be saved in Zotero/.test(n.text))).toBe(true);
    client.zotero.Item.prototype.saveTx = save;
    await sync(client);
    expect(keys(client)).toEqual(["FINE0000", "REFUSED0"]);
    expect(client.app.transferMonitor.getState().notices).toEqual([]);
  });

  for (const [what, fails] of [
    ["manifest.json", /GET .*\/manifest\.json/], ["the snapshot list", /LIST .*\/snapshots/],
    ["a change file", /GET .*\/200-a/], ["the change log list", /LIST .*\/changelog\/peer/],
  ] as const) {
    it(`${what} cannot be read`, async () => {
      folder({});
      await connect(client);
      const item = await newItem(client, "book", i => i.setField("title", "mine"));
      folder({ "changelog/peer/200-a.json": [event("NEWITEM0")] });
      const manifest = cloud.files.get(`${F}/manifest.json`);
      const last = client.app.state.lastSuccessfulSync;
      client.onRequest = (method, path) => { if (fails.test(`${method} ${path}`)) throw new Error("503"); };
      expect(await sync(client)).toBe(false);
      expect(client.app.state.lastSuccessfulSync).toBe(last);
      if (what === "manifest.json") expect(cloud.files.get(`${F}/manifest.json`)).toBe(manifest);
      client.onRequest = () => {};
      expect(await sync(client)).toBe(true);
      expect(keys(client)).toEqual([item.key, "NEWITEM0"].sort());
    });
  }

  it("one of two connections fails: the other one is synced, the status says error", async () => {
    folder({});
    await connect(client);
    const other = new Cloud();
    await connect(client, "gdrive", other);
    await newItem(client, "book", i => i.setField("title", "mine"));
    const files = other.files.size;
    client.onRequest = (_method, path) => {
      if (client.app.engine.activeKey() === "webdav" && path.endsWith("/manifest.json")) throw new Error("503");
    };
    expect(await sync(client)).toBe(false);
    expect(other.files.size).toBe(files + 1);
  });

  it("a damaged change file is reported, the rest arrives", async () => {
    folder({ "changelog/peer/201-b.json": [event("NEWITEM0")] });
    cloud.put(`${F}/changelog/peer/200-a.json`, "<html>");
    await connect(client).catch(() => {});
    expect(await sync(client)).toBe(false);
    expect(keys(client)).toEqual(["NEWITEM0"]);
    await newItem(client, "book", i => i.setField("title", "mine"));
    await sync(client);
    expect(cloud.names(`${F}/changelog/dev-A`)).toHaveLength(1);
  });
});

it("an empty device never deletes another device's baseline or changelog", async () => {
  folder({
    ...snapshot([event("PRESERVE")]), ...snapshot([], "dev-A", 101),
    "snapshots/102.json": [event("UNKNOWN0")],
    "changelog/peer/100-a.json": [event("PRESERVE")],
  });
  const before = [...cloud.files.keys()].filter(path => !path.includes("/101."));
  await connect(client);
  await client.app.engine.forceFullSync();
  for (const path of before) expect(cloud.files.has(path), path).toBe(true);
});

it("the last of two changes in one file counts", async () => {
  folder({ "changelog/peer/200-a.json": [
    event("CHANGED0"), event("CHANGED0", "item", { fields: { itemType: "book", title: "after" } }, { type: "modify", vectorClock: { peer: 11 } }),
  ] });
  await connect(client);
  expect(client.view().items.CHANGED0.title).toBe("after");
  expect(await client.app.engine.listConflicts()).toEqual([]);
  await change(client, client.item("CHANGED0"), i => i.setField("title", "mine"));
  expect(await sync(client)).toBe(true);
});
