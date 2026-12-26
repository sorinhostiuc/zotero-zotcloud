import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";
import { oldVersion } from "../world/legacy";

/** G-19: manifest.json that was cut off while it was written stopped every computer. */
afterEach(restoreClock);

const PATH = "/ZotCloud/manifest.json";
const pair = async (source = "") => {
  const cloud = new Cloud();
  if (source) cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
  const a = new Client("A", cloud), b = new Client("B", cloud, source);
  await a.start(); await b.start();
  const item = await newItem(a, "journalArticle", i => { i.setField("title", "T0"); i.setField("date", "2000"); });
  await connect(a); await connect(b);
  for (const client of [a, b, a, b]) await sync(client);
  await change(b, b.item(item.key), i => i.setField("volume", "1"));
  await sync(b); await sync(a);
  return { cloud, a, b, item };
};
const copies = (cloud: Cloud) => [...cloud.files.keys()].filter(path => /manifest\.damaged/.test(path));
const notices = (client: Client) => { client.use(); return client.app.transferMonitor.getState().notices.map((n: any) => n.text).join(); };

describe("a cut-off manifest.json", () => {
  it("is completed wherever it was cut, a copy is kept, and both computers go on without conflicts", async () => {
    const whole = (await pair()).cloud.files.get(PATH)!;
    for (let at = 0; at < whole.length - 1; at += 23) {
      const { cloud, a, b, item } = await pair();
      const damaged = cloud.files.get(PATH)!.slice(0, at);
      cloud.put(PATH, damaged);
      await change(a, item, i => i.setField("title", "after"));
      await change(b, b.item(item.key), i => i.setField("date", "2005"));
      for (const client of [a, b, a, b]) expect(await sync(client), `cut at ${at}, ${client.name}`).toBe(true);
      expect(copies(cloud).map(path => cloud.files.get(path)), `cut at ${at}`).toEqual([damaged]);
      for (const client of [a, b]) {
        expect(client.item(item.key).saved.fields, `cut at ${at}`).toEqual({ title: "after", date: "2005", volume: "1" });
        client.use();
        expect(await client.app.engine.listConflicts()).toEqual([]);
        expect(client.erased).toEqual([]);
      }
      expect(notices(a)).toMatch(/cut off/);
      const now = cloud.json(PATH);
      expect(Object.keys(now.devices).sort()).toEqual(["dev-A", "dev-B"]);
      expect(Object.keys(now.vectorClock).sort()).toEqual(["dev-A", "dev-B"]);
    }
  });

  for (const action of ["Force", "Push", "a new computer"]) it(`does not stop ${action}`, async () => {
    const { cloud, a, b, item } = await pair();
    cloud.put(PATH, cloud.files.get(PATH)!.slice(0, 200));
    await change(a, item, i => i.setField("title", "after"));
    a.use();
    let c = b;
    if (action === "Force") await a.app.engine.forceFullSync();
    else if (action === "Push") await a.app.engine.pushToCloud({ plan: await a.app.engine.planPush() });
    else { c = new Client("C", cloud); await c.start(); await connect(c); }
    for (const client of [a, b, c]) expect(await sync(client)).toBe(true);
    expect(c.item(item.key).saved.fields.title).toBe("after");
    expect(copies(cloud)).toHaveLength(1);
  });

  it("is not touched when it is something else, still being written, or cannot be copied", async () => {
    const { cloud, a, b } = await pair();
    const good = cloud.files.get(PATH)!;
    for (const other of ["<html>login", "{\"error\": \"quota\", \"mes", "{ damaged", "{\"error\":1}", "text"]) {
      cloud.put(PATH, other);
      expect(await sync(a), other).toBe(false);
      expect(cloud.files.get(PATH)).toBe(other);
    }
    expect(copies(cloud)).toEqual([]);

    // The rest arrives between the two reads.
    cloud.put(PATH, good.slice(0, 100));
    let reads = 0;
    a.onRequest = (method, path) => { if (method === "GET" && path === PATH && ++reads === 3) cloud.put(PATH, good); };
    await sync(a);
    expect(copies(cloud)).toEqual([]);
    expect(Object.keys(cloud.json(PATH).devices)).toHaveLength(2);

    cloud.put(PATH, good.slice(0, 100));
    a.onRequest = (method, path) => { if (method === "PUT" && /damaged/.test(path)) throw new Error("507"); };
    expect(await sync(a)).toBe(false);
    expect(cloud.files.get(PATH)).toBe(good.slice(0, 100));
    a.onRequest = () => {};
    expect(await sync(b)).toBe(true); // any computer can do it
    expect(await sync(a)).toBe(true);
  });

  it.skipIf(!oldVersion("v0.1.11"))("an old version goes on as well", async () => {
    const { cloud, a, b, item } = await pair(oldVersion("v0.1.11")!);
    cloud.put(PATH, cloud.files.get(PATH)!.slice(0, 300));
    await change(a, item, i => i.setField("title", "after"));
    expect(await sync(a)).toBe(true);
    for (const client of [b, a, b]) expect(await sync(client)).toBe(true);
    expect(b.item(item.key).saved.fields.title).toBe("after");
    await change(b, b.item(item.key), i => i.setField("title", "from the old one"));
    await sync(b); await sync(a);
    expect(a.item(item.key).saved.fields.title).toBe("from the old one");
  });
});
