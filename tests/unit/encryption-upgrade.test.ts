import { afterEach, describe, expect, it } from "vitest";
import { Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";
import { MemoryCloud } from "./crypto-cloud";
import { fakeLogins } from "./credential-helpers";
import { changed, Cloud as FileCloud, createClient, sha } from "./file-world";
import { ENCRYPTED, mode } from "./sealed-world";

const PASS = "patru cuvinte fara legatura";
const LEGACY = "extensions.zotcloud.encryptData";
const book = (title: string) => (item: any) => item.setField("title", title);
const titles = (client: Client) => Object.values(client.view().items).map((i: any) => i.title).sort();

afterEach(restoreClock);

/** A computer with what the real engine needs, and its own copy of the encryption code. */
async function computer(name: string, cloud: Cloud) {
  const client: any = new Client(name, cloud);
  await client.start();
  client.folder = await import("../../src/modules/crypto/folder");
  client.errors = await import("../../src/modules/utils/errors");
  client.logins = fakeLogins(10);
  client.on = () => { client.use(); (globalThis as any).Services.logins = client.logins; return client; };
  client.sync = () => { client.on(); return sync(client); };
  return client;
}

describe.skipIf(ENCRYPTED)("a profile that believed the old option, with the real engine", () => {
  it("still receives, sends nothing, and says why; the first choice sends what waited", async () => {
    const cloud = new Cloud();
    const a = await computer("A", cloud), b = await computer("B", cloud);
    a.on(); await connect(a);
    b.on(); await connect(b);
    a.prefs.set(LEGACY, true);
    a.on(); await newItem(a, "book", book("from A"));
    b.on(); await newItem(b, "book", book("from B"));
    expect(await b.sync()).toBe(true);
    cloud.log = [];
    expect(await a.sync()).toBe(false);
    expect(await a.sync()).toBe(false);
    expect(titles(a)).toEqual(["from A", "from B"]);
    expect(cloud.log.filter(l => /^A (PUT|DELETE|MKCOL|COPY|MOVE)/.test(l))).toEqual([]);
    expect(a.app.transferMonitor.getState().notices.filter((n: any) => n.text.includes("zotcloud-enc-decide"))).toHaveLength(1);

    a.on(); a.folder.continueUnencrypted("webdav", "/ZotCloud");
    expect(await a.sync()).toBe(true);
    expect(await b.sync()).toBe(true);
    expect(titles(b)).toEqual(["from A", "from B"]);
  });

  it("the second choice brings the whole library to the new folder, and leaves the old one as it is", async () => {
    const old = new Cloud();
    const a = await computer("A", old), b = await computer("B", new Cloud());
    a.on(); await connect(a);
    await newItem(a, "book", book("MARKER one"));
    expect(await a.sync()).toBe(true);
    a.prefs.set(LEGACY, true);
    a.on(); await newItem(a, "book", book("MARKER two"));
    await a.sync();
    const before = new Map(old.files);

    const encrypted = new MemoryCloud();
    a.on();
    const provider = encrypted.provider({ errors: a.errors });
    await a.folder.createEncryptedFolder(provider, "webdav", "/New", PASS, PASS);
    a.app.engine.addProvider("webdav", provider, "/New");
    await a.app.engine.initialSyncForConnection("webdav");
    expect(await a.sync()).toBe(true);
    expect(old.files).toEqual(before);

    b.on();
    const second = encrypted.provider({ errors: b.errors });
    await b.folder.joinEncryptedFolder(second, "webdav", "/New", PASS);
    b.app.engine.addProvider("webdav", second, "/New");
    await b.app.engine.initialSyncForConnection("webdav");
    expect(titles(b)).toEqual(["MARKER one", "MARKER two"]);
    await newItem(b, "book", book("MARKER three"));
    expect(await b.sync()).toBe(true);
    expect(await a.sync()).toBe(true);
    expect(titles(a)).toEqual(["MARKER one", "MARKER three", "MARKER two"]);

    const devices = [a, b].map(c => c.app.state.deviceId);
    for (const bytes of encrypted.received) {
      const text = Buffer.from(bytes).toString("latin1");
      for (const marker of ["MARKER", "manifest", "changelog", "snapshots", ...devices]) expect(text).not.toContain(marker);
    }
  });
});

it("in an encrypted folder files are named by their hash, and the patterns move nothing", async () => {
  mode.encrypted = true;
  const cloud = new FileCloud();
  const a = await createClient(cloud, "devA");
  a.prefs.set("extensions.zotcloud.folderOrganization", "itemtype");
  a.add("P1", "MARKER"); await changed(a, "P1");
  await a.sync();
  const [entry] = Object.values(cloud.manifest().files) as any[];
  const hash = sha("MARKER");
  expect(entry.cloudPath).toBe(`attachments/${hash}-${hash.slice(0, 8)}.pdf`);
  expect(await a.engine.getAttachmentSync().reorganizeAttachments()).toBe(0);
  await changed(a, "P1"); await a.sync();
  expect(cloud.paths(".pdf")).toHaveLength(1);
  mode.encrypted = ENCRYPTED;
});
