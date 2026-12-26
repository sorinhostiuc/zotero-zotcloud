import { afterEach, describe, expect, it } from "vitest";
import { Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";

afterEach(restoreClock);

const F = "/ZotCloud";
const snapshots = (cloud: Cloud) => cloud.names(`${F}/snapshots`).filter(name => /^\d+\.json$/.test(name));

/** What a computer that connects now gets. */
async function received(cloud: Cloud): Promise<string[]> {
  const other = new Client("Z", cloud);
  await other.start();
  await connect(other);
  return Object.values(other.view().items).map(item => item.title).sort();
}
const sent = (cloud: Cloud) => snapshots(cloud).length + cloud.names(`${F}/changelog/dev-A`).length;

async function failedConnect() {
  const cloud = new Cloud();
  const client = new Client("A", cloud);
  await client.start();
  await newItem(client, "book", i => i.setField("title", "mine"));
  client.onRequest = (method, path) => { if (method === "PUT" && path.includes("/snapshots/")) throw new Error("upload failed"); };
  await expect(connect(client)).rejects.toThrow("upload failed");
  client.onRequest = () => {};
  return { cloud, client };
}

describe("a failed first sync (C-04 of the credentials review)", () => {
  it("is run again by the normal sync, then not any more", async () => {
    const { cloud, client } = await failedConnect();
    expect(sent(cloud)).toBe(0);
    expect(await sync(client)).toBe(true);
    expect(sent(cloud)).toBe(1); // the whole library
    await newItem(client, "book", i => i.setField("title", "second"));
    expect(await sync(client)).toBe(true);
    expect(sent(cloud)).toBe(2); // only the new item
    expect(cloud.json(`${F}/changelog/dev-A/${cloud.names(`${F}/changelog/dev-A`).sort().pop()}`)).toHaveLength(1);
    expect(await received(cloud)).toEqual(["mine", "second"]);
  });

  it("is still pending after a restart", async () => {
    const { cloud, client } = await failedConnect();
    await client.start();
    expect(await sync(client)).toBe(true);
    expect(await received(cloud)).toEqual(["mine"]);
  });

  it("does not take a read error for an empty folder", async () => {
    const { cloud, client } = await failedConnect();
    const before = new Map(cloud.files);
    client.onRequest = (method, path) => { if (method === "GET" && path === `${F}/manifest.json`) throw new Error("503 busy"); };
    expect(await sync(client)).toBe(false);
    expect(cloud.files).toEqual(before);
    client.onRequest = () => {};
    expect(await sync(client)).toBe(true);
    expect(await received(cloud)).toEqual(["mine"]);
  });

  it("is not started twice while it is running", async () => {
    const cloud = new Cloud();
    const client = new Client("A", cloud);
    await client.start();
    await newItem(client, "book", i => i.setField("title", "mine"));
    let during: Promise<unknown> | undefined;
    client.onRequest = (method, path) => {
      if (method === "PUT" && path.includes("/snapshots/")) during ||= client.app.engine.syncNow({ manual: true });
    };
    await connect(client);
    await during;
    expect(during).toBeDefined();
    expect(snapshots(cloud)).toHaveLength(1);
  });

  it("is done once the other device's data is in, even if a file download fails", async () => {
    const cloud = new Cloud();
    const a = new Client("A", cloud), b = new Client("B", cloud);
    await a.start(); await b.start();
    const item = await newItem(a, "book", i => i.setField("title", "theirs"));
    await connect(a);
    b.use();
    const engine = b.app.engine;
    engine.downloadMissingFiles = async () => { throw new Error("1/1 attachments could not be downloaded"); };
    await expect(connect(b)).rejects.toThrow("could not be downloaded");
    expect(b.item(item.key)).not.toBeNull();
    expect(await b.app.replica.store.getMeta("joined:webdav")).toBe(true);
  });

  it("starts afresh after Disconnect", async () => {
    const { cloud, client } = await failedConnect();
    client.app.engine.removeProvider("webdav");
    await sync(client); // nothing connected
    expect(sent(cloud)).toBe(0);
    await connect(client);
    expect(await received(cloud)).toEqual(["mine"]);
  });
});

it("G-20: a first sync that succeeds clears what an earlier attempt or folder left", async () => {
  const a = new Client("A", new Cloud());
  await a.start();
  a.app.transferMonitor.notice("sync:webdav", "webdav: Uploads are stopped.");
  await connect(a);
  expect(a.app.transferMonitor.getState().notices).toEqual([]);
});
