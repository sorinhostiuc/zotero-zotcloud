import { afterEach, describe, expect, it } from "vitest";
import { change, Client, Cloud, connect, newItem, restoreClock, sync, time } from "../world/world";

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

  it("Force full sync keeps edits a failed connection has not received", async () => {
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

describe("a manifest.json an old version wrote back from an older copy", () => {
  it("does not make this device think it is alone", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start(); await connect(a); await connect(b); await sync(a);
    const log = a.app.engine.cloudLog, remote = { key: "webdav" };
    const full = cloud.json(`${F}/manifest.json`);
    a.use();
    expect((await log.peers(remote, full)).peers).toBe(true);
    const { "dev-B": _missing, ...devices } = full.devices;
    expect((await log.peers(remote, { ...full, devices })).peers).toBe(true);
  });
});

describe("change files of the same millisecond", () => {
  for (const [add, remove] of [["7-aaa", "7-zzz"], ["7-zzz", "7-aaa"]]) {
    it(`of an old version: a deletion comes after the addition (${add}, ${remove})`, async () => {
      const cloud = new Cloud();
      const a = new Client("A", cloud);
      await a.start(); await connect(a);
      const event = JSON.parse(batch("FROMX000", 7))[0];
      cloud.put(`${F}/changelog/x/${add}.json`, JSON.stringify([event]));
      cloud.put(`${F}/changelog/x/${remove}.json`, JSON.stringify([{ ...event, id: "e8", vectorClock: { x: 8 }, type: "delete", data: {} }]));
      await sync(a);
      expect(a.view().items).toEqual({});
    });
  }

  it("this version names its files in the order it wrote them, whatever the clock does", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud);
    await a.start(); await connect(a);
    // An old version uses the folder too, so a push writes change files.
    const manifest = cloud.json(`${F}/manifest.json`);
    cloud.put(`${F}/manifest.json`, JSON.stringify({ ...manifest, devices: { ...manifest.devices, old: { name: "Old" } } }));
    time.still = true;
    const written = () => cloud.log.filter(line => /PUT .*\/(changelog|snapshots)\/.*\.json$/.test(line) && !line.includes(".meta."))
      .map(line => Number(/\/(\d+)[^/]*$/.exec(line)![1]));
    const item = await newItem(a, "book", i => i.setField("title", "T"));
    await sync(a);
    await a.app.engine.pushToCloud();
    await change(a, item, i => i.setField("title", "after"));
    await sync(a);
    a.skew = -3600_000;
    await change(a, item, i => i.setField("title", "the clock went back"));
    await sync(a);
    const times = written();
    expect(times.length).toBeGreaterThanOrEqual(5);
    // In a push the snapshot is prepared first and uploaded last.
    expect(new Set(times).size).toBe(times.length);
    const logs = cloud.log.filter(line => /PUT .*\/changelog\//.test(line)).map(line => Number(/\/(\d+)[^/]*$/.exec(line)![1]));
    expect(logs).toEqual([...logs].sort((x, y) => x - y));
  });
});

describe("what the cloud says about an item, for deleting files of items that are gone", () => {
  const set = async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start();
    const item = await newItem(a, "book", i => i.setField("title", "T"));
    await connect(a); await connect(b);
    const items = async (client: Client) => {
      client.use();
      const { CloudItems } = client.app.cloudPlan;
      const files = [...cloud.files.keys()].filter(path => /changelog|snapshots/.test(path)).map(path => ({ path, size: 1 }));
      return new CloudItems(client.app.engine.getConnection("webdav").provider).refresh(files);
    };
    const known = async (client: Client, key: string) => !!(await items(client)).items.get(key)?.exists;
    return { cloud, a, b, item, items, known };
  };

  it("an item in the library or the Trash is known, an erased one is not", async () => {
    const { a, b, item, known } = await set();
    expect(await known(a, item.key)).toBe(true);
    expect(await known(a, "NEVERWAS")).toBe(false);
    const fresh = await newItem(b, "book", i => i.setField("title", "new"));
    await sync(b);
    expect(await known(a, fresh.key)).toBe(true); // before A synced
    await change(a, item, i => { i.deleted = true; });
    await sync(a); await sync(b);
    expect(await known(b, item.key)).toBe(true);
    a.use(); await item.eraseTx();
    await sync(a);
    expect(await known(a, item.key)).toBe(false);
  });

  it("erased here, but edited elsewhere: known, whatever the clocks say", async () => {
    for (const skew of [0, -86400_000, 86400_000]) {
      const { a, b, item, known } = await set();
      b.skew = skew;
      await change(b, b.item(item.key), i => i.setField("title", "work"));
      a.use(); await item.eraseTx();
      await sync(b); await sync(a);
      expect(await known(a, item.key)).toBe(true);
    }
  });

  it("both files of an open file conflict are in use, and items of groups count", async () => {
    const { cloud, a, items } = await set();
    const state = (hash: string, device: string) => ({
      id: "1", deviceId: device, timestamp: 1, vectorClock: { [device]: 1 }, type: "modify", entityType: "item", entityKey: "FILEITEM", libraryID: 1,
      data: { fields: { itemType: "attachment" }, attachmentHash: hash }, sync: { s: { "*": `${device}:1` }, v: { [device]: 1 } },
    });
    cloud.put(`${F}/changelog/x/1-a.json`, JSON.stringify([state("h1", "x")]));
    cloud.put(`${F}/changelog/y/1-a.group`, JSON.stringify([{ ...state("h2", "y"), groupID: 7 }]));
    const found = await items(a);
    expect([...found.hashes].sort()).toEqual(["h1", "h2"]);
    expect(found.items.get("FILEITEM")).toMatchObject({ exists: true, group: false });
  });

  it("a deletion by an old version that no history contains yet does not end an item", async () => {
    const { cloud, a, item, known } = await set();
    const event = { ...JSON.parse(batch(item.key, 1))[0], deviceId: "old", type: "delete", timestamp: Date.now(), data: {} };
    cloud.put(`${F}/changelog/old/1-a.json`, JSON.stringify([{ ...event, vectorClock: { old: 1 } }]));
    expect(await known(a, item.key)).toBe(true);
  });

  it("an entry of an old version that was applied before the item was erased does not keep it", async () => {
    const { cloud, a, known } = await set();
    cloud.put(`${F}/changelog/x/7-a.json`, batch("FROMX000", 7));
    names(cloud, { x: 7 });
    await sync(a);
    expect(a.item("FROMX000")).not.toBeNull();
    expect(await known(a, "FROMX000")).toBe(true);
    a.use(); await a.item("FROMX000").eraseTx();
    await sync(a);
    expect(await known(a, "FROMX000")).toBe(false);
  });

  it("anything unreadable is an error", async () => {
    const { cloud, a, known } = await set();
    cloud.put(`${F}/changelog/x/1-a.json`, "[]");
    a.onRequest = (_method, path) => { if (path.endsWith("/1-a.json")) throw new Error("503"); };
    await expect(known(a, "NEVERWAS")).rejects.toThrow("503");
    a.onRequest = () => {};
    cloud.put(`${F}/changelog/x/2-a.json`, "<html>");
    await expect(known(a, "NEVERWAS")).rejects.toThrow();
  });
});
