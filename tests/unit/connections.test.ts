import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";

afterEach(restoreClock);
const F = "/ZotCloud";

const batch = (key: string, counter: number) => JSON.stringify([{
  id: `e${counter}`, deviceId: "x", timestamp: counter, vectorClock: { x: counter }, type: "add",
  entityType: "item", entityKey: key, libraryID: 1, data: { fields: { itemType: "book", title: key } },
}]);
const names = (cloud: Cloud, devices: Record<string, number>) =>
  cloud.put(`${F}/manifest.json`, JSON.stringify({ vectorClock: devices, devices: {} }));

describe("two connections (contract 9)", () => {
  // Both orders, on a new connection and on one that is already in use.
  for (const first of ["webdav", "gdrive"]) for (const joined of [true, false]) {
    it(`a device named by one folder without its log does not hide its changes in the other (G-07, D-04; ${first} first, ${joined ? "in use" : "new"})`, async () => {
      const full = new Cloud(), ghost = new Cloud();
      const client = new Client("A", full);
      await client.start();
      const clouds = first === "webdav" ? [["webdav", ghost], ["gdrive", full]] as const : [["webdav", full], ["gdrive", ghost]] as const;
      const publish = () => {
        names(ghost, { x: 7 });
        names(full, { x: 7 });
        full.put(`${F}/changelog/x/7-a.json`, batch("FROMX000", 7));
      };
      if (!joined) publish();
      else { names(ghost, {}); names(full, {}); }
      for (const [key, cloud] of clouds) await connect(client, key, cloud);
      if (joined) publish();
      expect(await sync(client)).toBe(true);
      expect(client.view().items.FROMX000?.title).toBe("FROMX000");
      // And what x writes later, whichever folder it reaches.
      full.put(`${F}/changelog/x/8-b.json`, batch("FROMX001", 8));
      names(ghost, { x: 9 });
      expect(await sync(client)).toBe(true);
      expect(client.view().items.FROMX001?.title).toBe("FROMX001");
    });
  }

  it("changes that came from one go to the other, whose devices need not know the first (D-20)", async () => {
    const one = new Cloud(), two = new Cloud();
    const a = new Client("A", one), middle = new Client("M", one), b = new Client("B", two);
    for (const client of [a, middle, b]) await client.start();
    const item = await newItem(a, "book", i => i.setField("title", "T"));
    await connect(a); await connect(middle); await connect(middle, "gdrive", two); await connect(b);
    expect(b.view().items[item.key].title).toBe("T");
    // A number for a device without files here would stop 0.1.11 (D-04).
    expect(Object.keys(two.json(`${F}/manifest.json`).vectorClock).sort()).toEqual(["dev-B", "dev-M"]);
    await change(a, item, i => i.setField("title", "T2"));
    await sync(a); await sync(middle); await sync(b);
    expect(b.view().items[item.key].title).toBe("T2");
    await change(b, b.item(item.key), i => i.setField("date", "2001"));
    await sync(b); await sync(middle); await sync(a);
    expect(a.view().items[item.key]).toMatchObject({ title: "T2", date: "2001" });
    for (const client of [a, middle, b]) { client.use(); expect(await client.app.engine.listConflicts()).toEqual([]); }
  });

  it("Force full sync keeps what a failed connection has not received (D-03)", async () => {
    const one = new Cloud(), two = new Cloud();
    const client = new Client("A", one);
    await client.start();
    await connect(client); await connect(client, "gdrive", two);
    const item = await newItem(client, "book", i => i.setField("title", "T"));
    client.onRequest = () => { if (client.app.engine.activeKey() === "gdrive") throw new Error("503"); };
    expect(await client.app.engine.forceFullSync()).toMatch(/errors: gdrive/);
    client.onRequest = () => {};
    expect(await sync(client)).toBe(true);
    const sent = two.names(`${F}/changelog/dev-A`).flatMap(name => two.json(`${F}/changelog/dev-A/${name}`));
    expect(sent.map((e: any) => e.entityKey)).toContain(item.key);
  });
});

describe("knownItems(), for deleting files of items that are gone", () => {
  const set = async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start();
    const item = await newItem(a, "book", i => i.setField("title", "T"));
    await connect(a); await connect(b);
    const known = async (client: Client, key: string) => {
      client.use();
      return (await client.app.engine.knownItems("webdav"))(1, key);
    };
    return { cloud, a, b, item, known };
  };

  it("an item in the library, in the Trash, or published and not read yet is known; an erased one is not", async () => {
    const { a, b, item, known } = await set();
    expect(await known(a, item.key)).toBe(true);
    expect(await known(a, "NEVERWAS")).toBe(false);
    const fresh = await newItem(b, "book", i => i.setField("title", "new"));
    expect(await known(a, fresh.key)).toBe(false); // nobody can know yet
    await sync(b);
    expect(await known(a, fresh.key)).toBe(true); // before A synced
    await change(a, item, i => { i.deleted = true; });
    await sync(a); await sync(b);
    expect(await known(b, item.key)).toBe(true);
    a.use(); await item.eraseTx();
    await sync(a);
    expect(await known(a, item.key)).toBe(false);
    await sync(b);
    expect(await known(b, item.key)).toBe(true); // still in B's Trash
  });

  it("erased here, but edited elsewhere: known", async () => {
    const { a, b, item, known } = await set();
    await change(b, b.item(item.key), i => i.setField("title", "work"));
    await sync(b);
    a.use(); await item.eraseTx();
    expect(await known(a, item.key)).toBe(true);
    await sync(a);
    expect(await known(a, item.key)).toBe(true);
  });

  it("an item of a library this device cannot tell is known, and anything unreadable is an error", async () => {
    const { cloud, a, known } = await set();
    const event = JSON.parse(batch("INGROUP0", 1))[0];
    cloud.put(`${F}/changelog/x/1-a.json`, JSON.stringify([{ ...event, libraryID: 4 }]));
    expect(await known(a, "INGROUP0")).toBe(true);
    a.onRequest = (_method, path) => { if (path.endsWith("/1-a.json")) throw new Error("503"); };
    await expect(known(a, "NEVERWAS")).rejects.toThrow("503");
    a.onRequest = () => {};
    cloud.put(`${F}/changelog/x/2-a.json`, "<html>");
    await expect(known(a, "NEVERWAS")).rejects.toThrow();
  });
});
