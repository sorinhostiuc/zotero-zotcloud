import "./sealed-world";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { changed, Client, Cloud, createClient, FOLDER, LIST, sha } from "./file-world";

/**
 * A connection moves to another folder or server and keeps its key. An older
 * copy of a file on one computer must never replace the newer one on another.
 */
let cloud: Cloud;
let a: Client;
const realSetTimeout = globalThis.setTimeout;
beforeEach(async () => {
  cloud = new Cloud();
  a = await createClient(cloud, "devA");
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms = 0, ...args: any[]) =>
    realSetTimeout(fn, ms >= 100 ? 0 : ms, ...args)) as any);
});

const entryFor = (content: string) => cloud.manifest().files[sha(content)];
const connect = async (client: Client) => { client.use(); await client.engine.initialSyncForConnection("webdav"); };
const conflicts = (client: Client) => client.store.prepare("SELECT localHash, remoteHash FROM fileConflicts").all()
  .map((c: any) => ({ ...c }));
const settle = async (...clients: Client[]) => { for (let i = 0; i < 3; i++) for (const c of clients) await c.sync(); };
/** What the other server has: nothing, or the data of another computer. */
async function moveFolder(inUse = false): Promise<void> {
  cloud.files.clear();
  cloud.dirs.clear();
  if (!inUse) return;
  const c = await createClient(cloud, "devC");
  c.add("P3", "three"); await changed(c, "P3");
  await c.sync();
}
/** A and B both have v0 of P1. */
async function twoComputers(): Promise<Client> {
  a.add("P1", "v0"); await changed(a, "P1");
  await a.sync();
  const b = await createClient(cloud, "devB");
  await b.sync();
  expect(b.file("P1")).toBe("v0");
  return b;
}
/** Nobody went back to v0, and whoever still has it knows about the other version. */
function expectNewerKept(b: Client): void {
  expect(a.file("P1")).toBe("v1");
  expect(cloud.hashes().has(sha("v1"))).toBe(true);
  expect(conflicts(a)).toEqual([]);
  if (b.file("P1") !== "v1") {
    expect(b.file("P1")).toBe("v0");
    expect(conflicts(b)).toEqual([{ localHash: sha("v0"), remoteHash: sha("v1") }]);
  } else expect(conflicts(b)).toEqual([]);
}

describe("a newer file is not replaced by an older copy after a move", () => {
  for (const inUse of [false, true]) {
    for (const synced of [false, true]) {
      for (const first of ["A", "B"]) {
        it(`${inUse ? "folder in use" : "empty folder"}, edit ${synced ? "synced" : "not synced"} before, ${first} first`, async () => {
          const b = await twoComputers();
          a.use(); a.edit("P1", "v1");
          if (synced) await a.sync();
          await moveFolder(inUse);
          for (const client of first === "A" ? [a, b] : [b, a]) await connect(client);
          await settle(b, a);
          expectNewerKept(b);
          // Edited on top of v0, which the list says: B follows without a question.
          if (!synced) expect(b.file("P1")).toBe("v1");
        });
      }
    }
  }

  it("the list says which version an edited file replaces, also if its folder was in use", async () => {
    for (const inUse of [false, true]) {
      cloud = new Cloud();
      a = await createClient(cloud, "devA");
      a.add("P1", "v0"); await changed(a, "P1");
      await a.sync();
      a.edit("P1", "v1");
      await moveFolder(inUse);
      await connect(a);
      expect(entryFor("v1").supersedes, String(inUse)).toEqual({ P1: [sha("v0")] });
    }
  });
});

describe("the version here is not sent while its conflict is open", () => {
  /** A has v1 in the new folder; B joined with its old copy and has an open conflict. */
  async function staleCopy(): Promise<Client> {
    const b = await twoComputers();
    a.use(); a.edit("P1", "v1");
    await a.sync();
    await moveFolder();
    await connect(a);
    await connect(b);
    expect(conflicts(b)).toHaveLength(1);
    return b;
  }

  it("not at connect, not later, not when its item changes, not with Force", async () => {
    const b = await staleCopy();
    await changed(b, "P1");
    await settle(b, a);
    b.use(); await b.engine.forceFullSync();
    await settle(a, b);
    expectNewerKept(b);
    expect(entryFor("v0")).toBeUndefined();
    expect(b.uploads()).toEqual([]);
    expect(b.monitor.getState().notices.map((n: any) => n.text).join()).toMatch(/changed here and on another device|file-conflicts/);
  });

  it("a computer that never used this connection and has an old copy", async () => {
    const b = await twoComputers();
    a.use(); a.edit("P1", "v1");
    await a.sync();
    for (const table of ["syncedFiles", "seenEntries"]) b.store.exec(`DELETE FROM ${table}`);
    await moveFolder();
    await connect(a);
    await settle(a);
    await connect(b);
    await settle(b, a);
    expectNewerKept(b);
  });

  for (const [choice, winner] of [["local", "v0"], ["remote", "v1"]] as const) {
    it(`the user decides: ${choice}`, async () => {
      const b = await staleCopy();
      b.use();
      const [{ id }] = await b.engine.listFileConflicts();
      await b.engine.resolveFileConflict(id, choice);
      await settle(b, a);
      expect([a.file("P1"), b.file("P1")]).toEqual([winner, winner]);
      for (const content of ["v0", "v1"]) expect(cloud.hashes().has(sha(content))).toBe(true);
      expect([...conflicts(a), ...conflicts(b)]).toEqual([]);
    });
  }

  it("a real edit still goes to the cloud during a conflict, and says what it replaces", async () => {
    const b = await twoComputers();
    a.use(); a.edit("P1", "from A"); await a.sync();
    b.use(); b.edit("P1", "from B"); await b.sync();
    expect(conflicts(b)).toHaveLength(1);
    b.edit("P1", "from B again"); await b.sync();
    expect(entryFor("from B again").supersedes.P1).toContain(sha("from B"));
    await a.sync();
    expect(a.file("P1")).toBe("from A");
    expect(conflicts(a)).toHaveLength(1);
  });
});

describe("a conflict from the folder used before", () => {
  for (const choice of ["remote", "both"] as const) {
    it(`choosing ${choice} says that the other version is not there, and nothing changes`, async () => {
      const b = await twoComputers();
      a.use(); a.edit("P1", "v1"); await a.sync();
      b.use(); b.edit("P1", "v2"); await b.sync();
      expect(conflicts(b)).toHaveLength(1);
      await moveFolder();
      await connect(b);
      expect(cloud.hashes().has(sha("v2"))).toBe(true); // the open conflict does not hold it back here

      const [{ id }] = await b.engine.listFileConflicts();
      await expect(b.engine.resolveFileConflict(id, choice)).rejects.toThrow("not in the cloud folder used now");
      expect(b.file("P1")).toBe("v2");
      expect([...b.items.keys()]).toEqual(["P1"]);
      expect(conflicts(b)).toHaveLength(1);
      expect(b.downloads()).toEqual([]);

      // The computer with the other version comes, and both can be kept again.
      await connect(a);
      await settle(a, b);
      expect(a.file("P1")).toBe("v1");
      expect(b.file("P1")).toBe("v2");
      expect(conflicts(a)).toHaveLength(1);
    });
  }

  it("keeping the version here closes it", async () => {
    const b = await twoComputers();
    a.use(); a.edit("P1", "v1"); await a.sync();
    b.use(); b.edit("P1", "v2"); await b.sync();
    await moveFolder();
    await connect(b);
    const [{ id }] = await b.engine.listFileConflicts();
    await b.engine.resolveFileConflict(id, "local");
    expect(conflicts(b)).toEqual([]);
    expect(entryFor("v2").itemKeys).toEqual(["P1"]);
  });
});

for (const inUse of [false, true]) {
  it(`attachments off and an unreadable list: connecting to ${inUse ? "a folder in use" : "an empty folder"} works`, async () => {
    a.add("P1", "one"); await changed(a, "P1");
    await a.sync();
    await moveFolder(inUse);
    a.use();
    a.prefs.set("extensions.zotcloud.syncAttachments", false);
    cloud.fault = ({ op, path }) => {
      if (op === "GET" && path === LIST) throw new a.modules.errors.PermanentError("HTTP 403");
    };
    await connect(a);
    expect(cloud.files.has(`${FOLDER}/manifest.json`)).toBe(true);

    // With attachments on, the same is an error and not an empty list.
    a.prefs.set("extensions.zotcloud.syncAttachments", true);
    await expect(connect(a)).rejects.toThrow();
    cloud.fault = () => {};
    await a.sync();
    expect(entryFor("one").itemKeys).toEqual(["P1"]);
  });
}

describe("killed after any request while connecting to the new folder", () => {
  /** Run `once` without a kill to count the requests, then with one after each. */
  async function sweep(once: (at: number) => Promise<number>): Promise<void> {
    const total = await once(0);
    expect(total).toBeGreaterThan(10);
    for (let at = 1; at <= total; at++) await once(at);
  }
  async function connectKilledAt(client: Client, at: number): Promise<{ client: Client; requests: number }> {
    client.use();
    cloud.resetCount();
    cloud.fault = ({ n }) => n === at ? () => { client.kill(); throw new Error("killed"); } : undefined;
    await connect(client).catch(err => { if (!at) throw err; });
    const requests = cloud.requests;
    cloud.fault = () => {};
    return { client: at ? await client.restart() : client, requests };
  }

  for (const inUse of [false, true]) {
    it(`${inUse ? "folder in use" : "empty folder"}: every file once, with an edited one and one in the Trash`, () => sweep(async (at) => {
      cloud = new Cloud();
      a = await createClient(cloud, "devA");
      const book = a.add("BOOK", undefined, { isAttachment: () => false, isRegularItem: () => true });
      a.add("P1", "v0"); a.add("P2", "two", { parentKey: "BOOK", parentItem: book });
      for (const key of ["BOOK", "P1", "P2"]) await changed(a, key);
      await a.sync();
      book.deleted = true;
      await changed(a, "BOOK"); await a.sync();
      a.edit("P1", "v1");
      await moveFolder(inUse);

      const { client, requests } = await connectKilledAt(a, at);
      await client.sync(); await client.sync();
      book.deleted = false;
      await changed(client, "BOOK"); await client.sync(); await client.sync();
      const wanted = [...(inUse ? ["three"] : []), "two", "v1"];
      expect(Object.keys(cloud.manifest().files).sort(), `at ${at}`).toEqual(wanted.map(sha).sort());
      expect(cloud.paths(".pdf"), `at ${at}`).toHaveLength(wanted.length);
      expect(entryFor("v1").supersedes, `at ${at}`).toEqual({ P1: [sha("v0")] });
      expect([client.uploads(), conflicts(client)], `at ${at}`).toEqual([[], []]);
      return requests;
    }), 120000);
  }

  it("a computer with an old copy joins", () => sweep(async (at) => {
    cloud = new Cloud();
    a = await createClient(cloud, "devA");
    const b = await twoComputers();
    a.use(); a.edit("P1", "v1");
    await a.sync();
    await moveFolder();
    await connect(a);
    const { client, requests } = await connectKilledAt(b, at);
    await settle(client, a);
    expect([a.file("P1"), entryFor("v0"), conflicts(client).length], `at ${at}`).toEqual(["v1", undefined, 1]);
    return requests;
  }), 120000);
});
