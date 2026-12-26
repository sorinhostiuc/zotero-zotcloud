import { ENCRYPTED } from "./sealed-world";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changed, Client, Cloud, createClient, FOLDER, LIST, setClockOffset, sha } from "./file-world";

/**
 * What other devices do while files are removed, uploaded or moved. G1 to H6
 * are the reproductions of the independent review.
 */

let cloud: Cloud;
const realSetTimeout = globalThis.setTimeout;
const DAY = 24 * 60 * 60 * 1000;
beforeEach(() => {
  cloud = new Cloud();
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms = 0, ...args: any[]) =>
    realSetTimeout(fn, ms >= 100 ? 0 : ms, ...args)) as any);
});
afterEach(() => { setClockOffset(0); });

const later = (days: number) => setClockOffset(days * DAY);
const entryOf = (c: string) => cloud.manifest().files[sha(c)];
/** The list names a file with exactly this content. */
const listedExists = (c: string) => {
  const file = entryOf(c) && cloud.files.get(`${FOLDER}/${entryOf(c).cloudPath}`);
  return !!file && new TextDecoder().decode(file.data) === c;
};
const sameName = (item: any, title: string) => { item.getField = (f: string) => f === "title" ? title : ""; return item; };
const provider = (c: Client) => c.engine.connections[0].provider;
const cleanup = async (c: Client) => c.engine.executeCloudCleanup(await c.engine.planCloudCleanup());
const isPdf = (path: string) => path.endsWith(".pdf");

/** An item with the content "same" was added and erased on device A. */
async function erased(): Promise<Client> {
  const a = await createClient(cloud, "devA");
  a.add("GONE", "same"); await changed(a, "GONE"); await a.sync();
  // Logs of the same millisecond have no order: another device could apply the
  // deletion first, keep the item, and so rightly keep the file.
  await new Promise(resolve => realSetTimeout(resolve, 3));
  a.items.delete("GONE"); await changed(a, "GONE", "delete"); await a.sync();
  return a;
}
/** ... and its file can be removed now. */
async function due(): Promise<Client> {
  const a = await erased();
  await cleanup(a);
  later(31);
  return a;
}
/** Another device adds the same content under the same name. */
async function adopt(): Promise<Client> {
  const b = await createClient(cloud, "devB");
  sameName(b.add("NEW", "same"), "GONE"); await changed(b, "NEW"); await b.sync();
  return b;
}
function editManifest(change: (manifest: any) => void): void {
  const path = `${FOLDER}/manifest.json`;
  const manifest = JSON.parse(new TextDecoder().decode(cloud.files.get(path)!.data));
  change(manifest);
  cloud.put(path, JSON.stringify(manifest));
}

describe("cleanup and other devices", () => {
  it("the undisturbed case removes the file after the grace period", async () => {
    await cleanup(await due());
    expect(cloud.hashes().has(sha("same"))).toBe(false);
    expect(entryOf("same")).toBeUndefined();
  });

  for (const ready of [false, true]) {
    it(`G1: cleanup fails, another device uses the file, Resume and a new cleanup keep it (due: ${ready})`, async () => {
      const a = ready ? await due() : await erased();
      const plan = await a.engine.planCloudCleanup();
      cloud.fault = ({ op, path }) => { if (op === "DELETE" && isPdf(path)) throw new a.modules.errors.PermanentError("HTTP 423"); };
      await a.engine.executeCloudCleanup(plan).catch(() => {});
      cloud.fault = () => {};
      await adopt(); a.use();
      const [op] = await a.engine.listInterruptedOperations();
      expect(!!op).toBe(ready);
      if (op) await expect(a.engine.resumeOperation(op)).rejects.toThrow("Nothing was removed");
      await cleanup(a);
      expect(listedExists("same")).toBe(true);
    });

    it(`G2: another device uses the file while cleanup runs (due: ${ready})`, async () => {
      const a = ready ? await due() : await erased();
      const plan = await a.engine.planCloudCleanup();
      const remove = provider(a).delete.bind(provider(a));
      let raced = false;
      provider(a).delete = async (p: string) => { raced = true; await adopt(); a.use(); return remove(p); };
      await a.engine.executeCloudCleanup(plan);
      expect(raced).toBe(ready);
      expect(ready || cloud.hashes().has(sha("same"))).toBe(true);
      if (ready) expect(listedExists("same")).toBe(true); // its own copy, not the one that went
    });
  }

  it("a device that reused the file before it was marked sends it again", async () => {
    const a = await createClient(cloud, "devA");
    a.add("P1", "same"); await changed(a, "P1"); await a.sync();
    const b = await createClient(cloud, "devB");
    sameName(b.add("NEW", "same"), "P1"); await changed(b, "NEW");
    let marked = false;
    cloud.fault = ({ op, path }) => {
      if (marked || op !== "PUT" || path !== LIST) return;
      marked = true;
      const list = cloud.manifest();
      list.files[sha("same")].removedAt = list.files[sha("same")].cleanupAt = new Date().toISOString();
      cloud.put(LIST, JSON.stringify(list));
    };
    const old = entryOf("same").cloudPath;
    await b.sync();
    cloud.fault = () => {};
    await b.sync({ manual: true, retryFailed: true });
    expect(marked).toBe(true);
    expect(entryOf("same").cloudPath).not.toBe(old);
    expect(entryOf("same").cleanupAt).toBeUndefined();
    expect(listedExists("same")).toBe(true);
  });

  for (const days of [0, 31]) {
    it(`H2: an old list that lost the new owner is no reason to remove (${days} days)`, async () => {
      const a = await due();
      const stale = JSON.stringify(cloud.manifest());
      const b = await adopt();
      cloud.put(LIST, stale);
      // Neither the device that has the item nor another one.
      a.use(); await cleanup(a);
      expect(cloud.hashes().has(sha("same"))).toBe(true);
      b.use(); await b.sync(); later(31 + days); await cleanup(b);
      expect(b.items.has("NEW")).toBe(true);
      expect(listedExists("same")).toBe(true);
      expect(entryOf("same").itemKeys).toContain("NEW");
    });
  }

  it("an item that only a change log or snapshot knows blocks the removal", async () => {
    for (const path of ["changelog/devA/9999999999998-x.json", "changelog/devA/9999999999998-x.trash",
      "changelog/devA/9999999999998-x.group", "snapshots/9999999999998.json", "snapshots/9999999999998.deleted"]) {
      cloud = new Cloud();
      const a = await due();
      const event = { type: "add", entityType: "item", entityKey: "ELSE", timestamp: Date.now(), data: { attachmentHash: sha("same") } };
      cloud.put(`${FOLDER}/${path}`, JSON.stringify([event]));
      expect((await a.engine.planCloudCleanup()).connections[0].files, path).toEqual([]);
      cloud.put(`${FOLDER}/${path}`, "{ damaged");
      await expect(a.engine.planCloudCleanup(), path).rejects.toThrow();
    }
  });

  it("refuses and says why when an older version uses the folder", async () => {
    const a = await due();
    const plan = await a.engine.planCloudCleanup();
    expect(plan.connections[0].remove).toHaveLength(1);
    editManifest(m => { m.devices.old = { name: "Office PC", lastSeen: "2026-01-02T00:00:00Z", pluginVersion: "0.1.0" }; });
    const refused = await a.engine.planCloudCleanup();
    expect(refused.blockers[0]).toMatch(/older version.*Office PC \(last seen 2026-01-02\)/);
    await expect(a.engine.executeCloudCleanup(refused)).rejects.toThrow("Office PC");
    // Also if only the preview was made without it.
    await expect(a.engine.executeCloudCleanup({ ...refused, blockers: [] })).rejects.toThrow("Office PC");
    editManifest(m => { delete m.devices.old; });
    cloud.put(`${FOLDER}/changelog/unknown/1-a.json`, "[]");
    expect((await a.engine.planCloudCleanup()).blockers[0]).toContain("unknown");
    expect(cloud.hashes().has(sha("same"))).toBe(true);
  });

  it("stops when an older version appears while files are removed", async () => {
    const a = await due();
    const plan = await a.engine.planCloudCleanup();
    let begun = false;
    cloud.fault = ({ op, path }) => {
      if (begun || op !== "LIST" || !path.endsWith("/changelog") || cloud.log.filter(l => l.startsWith("LIST") && l.endsWith("/changelog")).length < 3) return;
      begun = true;
      editManifest(m => { m.devices.old = { name: "Office PC" }; });
    };
    cloud.resetCount(); cloud.log.length = 0;
    await a.engine.executeCloudCleanup(plan).catch(() => {});
    expect(begun).toBe(true);
    expect(cloud.hashes().has(sha("same"))).toBe(true);
  });

  it("H4: keeps the old version when the current file is missing", async () => {
    const a = await createClient(cloud, "devA");
    a.add("E", "v1"); await changed(a, "E"); await a.sync();
    a.edit("E", "v2 longer"); await a.sync();
    expect((await a.engine.planCloudCleanup()).connections[0].files).toHaveLength(1);
    const path = `${FOLDER}/${entryOf("v2 longer").cloudPath}`;
    const { data } = cloud.files.get(path)!;
    cloud.files.delete(path);
    expect((await a.engine.planCloudCleanup()).connections[0].files).toEqual([]);
    cloud.put(path, data.slice(0, 3)); // cut off
    expect((await a.engine.planCloudCleanup()).connections[0].files).toEqual([]);
  });

  it("the last version stays when its successor goes during the removal", async () => {
    const a = await createClient(cloud, "devA");
    a.add("E", "v1"); await changed(a, "E"); await a.sync();
    a.edit("E", "v2 longer"); await a.sync();
    await cleanup(a); later(31);
    const plan = await a.engine.planCloudCleanup();
    expect(plan.connections[0].remove).toHaveLength(1);
    const current = `${FOLDER}/${entryOf("v2 longer").cloudPath}`;
    cloud.fault = ({ op, path }) => { if (op === "INFO" && path === current) cloud.files.delete(current); };
    await a.engine.executeCloudCleanup(plan).catch(() => {});
    expect(cloud.files.has(current)).toBe(false);
    expect(cloud.hashes().has(sha("v1"))).toBe(true);
  });

  it("H5: the item is back between preview and confirmation", async () => {
    const a = await createClient(cloud, "devA");
    a.add("GONE", "same"); await changed(a, "GONE"); await a.sync();
    const item = a.items.get("GONE");
    a.items.delete("GONE"); await changed(a, "GONE", "delete"); await a.sync();
    await cleanup(a); later(31);
    const plan = await a.engine.planCloudCleanup();
    expect(plan.connections[0].remove).toHaveLength(1);
    a.items.set("GONE", item);
    await a.engine.executeCloudCleanup(plan).catch(() => {});
    expect(cloud.hashes().has(sha("same"))).toBe(true);
  });

  it("keeps both versions of a file in conflict", async () => {
    const a = await due();
    expect((await a.engine.planCloudCleanup()).connections[0].files).toHaveLength(1);
    await a.modules.fileState.FileState.addConflict({
      connection: a.engine.connections[0].key, libraryID: 1, itemKey: "X", localHash: sha("other"), remoteHash: sha("same"),
    });
    expect((await a.engine.planCloudCleanup()).connections[0].files).toEqual([]);
  });

  it("keeps a file that another entry also names", async () => {
    const a = await due();
    const list = cloud.manifest();
    list.files[sha("other")] = { ...list.files[sha("same")], removedAt: undefined, cleanupAt: undefined, itemKeys: ["K"], itemKey: "K" };
    cloud.put(LIST, JSON.stringify(list));
    expect((await a.engine.planCloudCleanup()).connections[0].remove).toEqual([]);
  });

  it("does not mark an entry that changes after the check", async () => {
    const a = await erased();
    const plan = await a.engine.planCloudCleanup();
    let raced = false;
    cloud.fault = ({ op, path }) => {
      if (raced || op !== "PUT" || path !== LIST) return;
      raced = true;
      const list = cloud.manifest();
      list.files[sha("same")].itemKeys = ["GONE", "NEW"];
      cloud.put(LIST, JSON.stringify(list));
    };
    await a.engine.executeCloudCleanup(plan);
    expect(raced).toBe(true);
    expect(entryOf("same").cleanupAt).toBeUndefined();
  });

  it("keeps a file whose content is replaced while the cleanup runs", async () => {
    const a = await due();
    const plan = await a.engine.planCloudCleanup();
    const path = `${FOLDER}/${entryOf("same").cloudPath}`;
    let replaced = false;
    // When the operation is in the journal, between its two listings.
    const begin = a.modules.journal.OperationJournal.begin;
    a.modules.journal.OperationJournal.begin = async (...args: any[]) => {
      const op = await begin.apply(a.modules.journal.OperationJournal, args);
      replaced = true;
      cloud.put(path, "diff"); // the same size: only the etag tells
      return op;
    };
    await a.engine.executeCloudCleanup(plan).catch(() => {});
    expect(replaced).toBe(true);
    expect(cloud.files.has(path)).toBe(true);
  });

  it("G-UI U-06: Delete fails on a file, another device uses it, Resume and Abandon keep it", async () => {
    for (const choice of ["resume", "abandon"]) {
      cloud = new Cloud();
      const a = await createClient(cloud, "devA");
      a.add("P1", "same"); await changed(a, "P1"); await a.sync();
      cloud.fault = ({ op, path }) => { if (op === "DELETE" && isPdf(path)) throw new a.modules.errors.PermanentError("HTTP 423"); };
      await a.engine.deleteAllCloudData().catch(() => {});
      a.engine.stopPeriodicSync();
      cloud.fault = () => {};
      const b = await createClient(cloud, "devB");
      sameName(b.add("NEW", "same"), "P1"); await changed(b, "NEW"); await b.sync();
      a.use();
      const before = cloud.paths();
      const [op] = await a.engine.listInterruptedOperations();
      if (choice === "resume") await expect(a.engine.resumeOperation(op)).rejects.toThrow("Nothing was removed");
      else await a.engine.abandonOperation(op, await a.engine.planAbandonOperation(op));
      expect(cloud.paths()).toEqual(before);
      expect(listedExists("same")).toBe(true);
    }
  });

  it("Delete stops when another device writes while it runs", async () => {
    const a = await createClient(cloud, "devA");
    a.add("P1", "same"); await changed(a, "P1"); await a.sync();
    let joined = false;
    cloud.fault = ({ op, path }) => {
      if (joined || op !== "DELETE" || !/\/(changelog|snapshots)\//.test(path)) return;
      joined = true;
      return () => {
        const list = cloud.manifest();
        list.files[sha("same")].itemKeys.push("NEW");
        cloud.put(LIST, JSON.stringify(list));
      };
    };
    await a.engine.deleteAllCloudData().catch(() => {});
    a.engine.stopPeriodicSync();
    expect(joined).toBe(true);
    expect(listedExists("same")).toBe(true);
  });

  it("an entry that is used again at the last moment stays in the list", async () => {
    const a = await due();
    const plan = await a.engine.planCloudCleanup();
    let raced = false;
    cloud.fault = ({ op, path }) => {
      if (raced || op !== "PUT" || path !== LIST) return;
      raced = true; // the file is gone; now its entry is to be removed
      cloud.put(`${FOLDER}/attachments/again.pdf`, "same");
      const list = cloud.manifest();
      const entry = list.files[sha("same")];
      for (const field of ["removedAt", "removedBy", "cleanupAt", "cleanupBy"]) delete entry[field];
      entry.cloudPath = "attachments/again.pdf";
      cloud.put(LIST, JSON.stringify(list));
    };
    await a.engine.executeCloudCleanup(plan);
    expect(raced).toBe(true);
    expect(listedExists("same")).toBe(true);
  });

  it("a file is never sent to a path that is marked for removal, even if it looks free", async () => {
    await due();
    const old = entryOf("same").cloudPath;
    cloud.files.delete(`${FOLDER}/${old}`); // removed, but its entry not yet: the request may still be repeated
    await adopt();
    expect(entryOf("same").cloudPath).not.toBe(old);
    expect(listedExists("same")).toBe(true);
  });

  it("G-13: a file that only the database of this computer knows to be in use stays", async () => {
    for (const where of ["synced", "local", "pending"]) {
      cloud = new Cloud();
      later(0);
      const a = await due();
      expect((await a.engine.planCloudCleanup()).connections[0].remove).toHaveLength(1);
      a.add("NEW", "same"); // neither the list nor a change log names it
      const { fileState, store } = a.modules;
      const key = a.engine.connections[0].key;
      if (where === "synced") await fileState.FileState.setSynced(key, 1, "NEW", { hash: sha("same"), origin: "local" });
      if (where === "local") await fileState.FileState.setLocal(1, "NEW", { hash: sha("same"), size: 4, mtime: 1 });
      if (where === "pending") {
        await store.query("INSERT INTO pendingUploads (connection, libraryID, itemKey, hash) VALUES (?, 1, 'NEW', ?)", [key, sha("same")]);
      }
      expect((await a.engine.planCloudCleanup()).connections[0].files, where).toEqual([]);
    }
  });

  it("an owner that exists in a change log without a file blocks the removal", async () => {
    const a = await due();
    cloud.put(`${FOLDER}/changelog/devA/9999999999998-x.json`, JSON.stringify([
      { type: "modify", entityType: "item", entityKey: "NOHASH", timestamp: Date.now(), data: { fields: {} } },
    ]));
    expect((await a.engine.planCloudCleanup()).connections[0].files).toHaveLength(1);
    const list = cloud.manifest();
    list.files[sha("same")].itemKeys.push("NOHASH");
    cloud.put(LIST, JSON.stringify(list));
    expect((await a.engine.planCloudCleanup()).connections[0].files).toEqual([]);
  });
});

describe("G-10: the age of a mark", () => {
  const plan = async (c: Client) => { c.use(); return (await c.engine.planCloudCleanup()); };
  const kept = () => cloud.hashes().has(sha("same"));

  it("does not depend on the clock of the computer that marked", async () => {
    for (const days of [-31, -4000, 31]) {
      cloud = new Cloud();
      const a = await erased();
      await cleanup(a);
      const list = cloud.manifest();
      list.files[sha("same")].cleanupAt = new Date(Date.now() + days * DAY).toISOString();
      cloud.put(LIST, JSON.stringify(list));
      const b = await createClient(cloud, "devB");
      b.add("B1", "other"); await changed(b, "B1"); await b.sync();
      const first = await plan(b);
      expect(first.blockers).toEqual([]);
      expect(first.connections[0].remove, `${days}`).toEqual([]);
      await b.engine.executeCloudCleanup(first);
      expect(kept(), `${days}`).toBe(true);
      later(29);
      expect((await plan(b)).connections[0].remove, `${days}`).toEqual([]);
      later(31);
      expect((await plan(b)).connections[0].remove, `${days}`).toHaveLength(1);
      later(0);
    }
  });

  it("C1: a computer whose own clock is 31 days ahead refuses", async () => {
    const a = await erased();
    await cleanup(a);
    const b = await createClient(cloud, "devB");
    b.add("B1", "other"); await changed(b, "B1"); await b.sync();
    const real = Date.now();
    cloud.time = () => real;
    later(31);
    for (const c of [b, a]) {
      const refused = await plan(c);
      expect(refused.blockers[0]).toContain("differ by more than a day");
      await expect(c.engine.executeCloudCleanup({ ...refused, blockers: [] })).rejects.toThrow("differ by more than a day");
    }
    expect(kept()).toBe(true);
  });

  it("refuses when the service does not tell its time", async () => {
    const a = await due();
    cloud.time = () => null;
    const refused = await plan(a);
    expect(refused.blockers[0]).toContain("does not report its time");
    await expect(a.engine.executeCloudCleanup({ ...refused, blockers: [] })).rejects.toThrow("does not report its time");
    expect(kept()).toBe(true);
  });

  it("starts counting again when a clock went backwards", async () => {
    const a = await due();
    expect((await plan(a)).connections[0].remove).toHaveLength(1);
    later(1); // both had been wrong
    expect((await plan(a)).blockers[0]).toContain("went backwards");
    expect((await plan(a)).connections[0].remove).toEqual([]);
    later(20);
    expect((await plan(a)).connections[0].remove).toEqual([]);
    later(32);
    expect((await plan(a)).connections[0].remove).toHaveLength(1);
  });

  it("needs both clocks: 30 days by one of them are not enough", async () => {
    for (const [local, server] of [[30.1, 29.5], [29.5, 30.1]]) {
      cloud = new Cloud();
      later(0);
      const a = await erased();
      const start = Date.now();
      cloud.time = () => start;
      await cleanup(a);
      later(local); cloud.time = () => start + server * DAY;
      const checked = await plan(a);
      expect(checked.blockers).toEqual([]);
      expect(checked.connections[0].remove).toEqual([]);
    }
  });

  it("a file used again and marked once more starts again; so it is after a restart", async () => {
    let a = await due();
    a = await a.restart();
    expect((await plan(a)).connections[0].remove).toHaveLength(1);
    const list = cloud.manifest();
    list.files[sha("same")].cleanupAt = new Date(Date.now() - 1000).toISOString();
    cloud.put(LIST, JSON.stringify(list));
    expect((await plan(a)).connections[0].remove).toEqual([]);
  });
});

describe("one name, two contents", () => {
  it("H6: two devices upload different PDFs under one name at the same time", async () => {
    const a = await createClient(cloud, "devA");
    a.add("AAA", "version from A"); await changed(a, "AAA");
    const b = await createClient(cloud, "devB");
    sameName(b.add("BBB", "version from B!!"), "AAA"); await changed(b, "BBB");
    // B chose its path before A's file arrived.
    const list = provider(b).list.bind(provider(b));
    provider(b).list = async (d: string) => d.endsWith("/attachments") ? [] : list(d);
    a.use();
    const info = provider(a).getFileInfo.bind(provider(a));
    let fired = false;
    provider(a).getFileInfo = async (path: string) => {
      const result = await info(path);
      if (!fired && isPdf(path)) { fired = true; await b.sync(); a.use(); }
      return result;
    };
    await a.sync();
    b.use(); provider(b).list = list; await b.sync(); a.use(); await a.sync();
    expect(fired).toBe(true);
    for (const content of ["version from A", "version from B!!"]) expect(listedExists(content), content).toBe(true);
  });
});

describe("an old list written back after a move", () => {
  async function moved(): Promise<{ a: Client; stale: string; old: string }> {
    const a = await createClient(cloud, "devA");
    a.add("P1", "A one"); await changed(a, "P1"); await a.sync();
    const stale = JSON.stringify(cloud.manifest());
    const old = entryOf("A one").cloudPath;
    a.prefs.set("extensions.zotcloud.folderOrganization", "itemtype"); a.use();
    await a.engine.connections[0].attachmentSync.reorganizeAttachments();
    expect(entryOf("A one").cloudPath).not.toBe(old);
    expect(cloud.paths(".pdf")).toHaveLength(1);
    cloud.put(LIST, stale);
    return { a, stale, old };
  }

  it.skipIf(ENCRYPTED)("H3: the device that moved it corrects the list", async () => {
    const { a } = await moved();
    await a.sync(); await a.sync();
    expect(listedExists("A one")).toBe(true);
    expect(cloud.paths(".pdf")).toHaveLength(1);
  });

  it.skipIf(ENCRYPTED)("a device that never saw the new place finds the file", async () => {
    await moved();
    const c = await createClient(cloud, "devC");
    c.add("P1");
    await c.engine.forceFullSync();
    expect(c.file("P1")).toBe("A one");
  });

  it.skipIf(ENCRYPTED)("is uploaded again when it is nowhere", async () => {
    const { a } = await moved();
    for (const path of cloud.paths(".pdf")) cloud.files.delete(path);
    await a.sync(); await a.sync();
    expect(listedExists("A one")).toBe(true);
  });

  it.skipIf(ENCRYPTED)("G-13: the former file stays when the list names it again before the DELETE", async () => {
    for (const how of ["an old list", "another content"]) {
      cloud = new Cloud();
      const a = await createClient(cloud, "devA");
      a.add("P1", "A one"); await changed(a, "P1"); await a.sync();
      const stale = cloud.manifest();
      const old = entryOf("A one").cloudPath;
      a.prefs.set("extensions.zotcloud.folderOrganization", "itemtype"); a.use();
      let raced = false;
      cloud.fault = ({ op, path }) => {
        // The first look at the list after the new place was written.
        if (raced || op !== "GET" || path !== LIST || entryOf("A one").cloudPath === old) return;
        raced = true;
        const list = how === "an old list" ? stale : cloud.manifest();
        if (how === "another content") list.files[sha("other")] = { ...stale.files[sha("A one")], itemKey: "X", itemKeys: ["X"] };
        cloud.put(LIST, JSON.stringify(list));
      };
      await a.engine.connections[0].attachmentSync.reorganizeAttachments();
      expect(raced, how).toBe(true);
      expect(cloud.files.has(`${FOLDER}/${old}`), how).toBe(true);
      expect(listedExists("A one"), how).toBe(true);
    }
  });

  it.skipIf(ENCRYPTED)("a crash at any request of a move leaves the file where the list says", async () => {
    let n = 0;
    for (let finished = false; !finished;) {
      n++;
      cloud = new Cloud();
      const a = await createClient(cloud, "devA");
      a.add("P1", "A one"); await changed(a, "P1"); await a.sync();
      a.prefs.set("extensions.zotcloud.folderOrganization", "itemtype"); a.use();
      let count = 0;
      cloud.fault = () => { if (++count === n) return () => { a.kill(); throw new Error("killed"); }; };
      await a.engine.connections[0].attachmentSync.reorganizeAttachments().catch(() => {});
      finished = count < n;
      expect(listedExists("A one"), `crash at ${n}`).toBe(true);
    }
    expect(n).toBeGreaterThan(8);
  });
});

describe.skipIf(ENCRYPTED)("G-12: a move while the storage is full", () => {
  const files = () => cloud.paths("/attachments/").filter(p => p !== LIST);
  const itemType = (c: Client, value: string) => { c.prefs.set("extensions.zotcloud.folderOrganization", value); c.use(); };
  const reorganize = (c: Client) => c.engine.connections[0].attachmentSync.reorganizeAttachments();

  /** Every copy arrives cut off, with an error; the list itself can still be written. */
  async function full(count = 1) {
    const a = await createClient(cloud, "devA");
    for (let i = 1; i <= count; i++) { a.add(`P${i}`, `content ${i}`); await changed(a, `P${i}`); }
    await a.sync();
    itemType(a, "itemtype");
    const copy = provider(a).copy.bind(provider(a));
    const upload = provider(a).upload.bind(provider(a));
    const tried: string[] = [];
    provider(a).copy = async (_from: string, to: string) => { tried.push(to); cloud.put(to, "cut"); throw new a.modules.errors.QuotaError("507"); };
    provider(a).upload = async (p: string, data: any) => {
      if (isPdf(p)) throw new a.modules.errors.QuotaError("507");
      return upload(p, data);
    };
    await expect(reorganize(a)).rejects.toThrow();
    return { a, tried, room: () => { provider(a).copy = copy; provider(a).upload = upload; } };
  }

  it("the partial copy is recorded, reused and finished by a later sync, without a leftover", async () => {
    const { a, room } = await full();
    expect(files()).toHaveLength(2);
    expect(listedExists("content 1")).toBe(true);
    const { movingTo } = entryOf("content 1");
    expect(files()).toContain(`${FOLDER}/${movingTo}`);
    expect((await a.engine.planPush()).connections[0].foreign).toEqual([]);

    await reorganize(a).catch(() => {});
    expect(files(), "no second partial copy").toHaveLength(2);
    await a.sync(); // still full: the sync itself goes on
    expect(listedExists("content 1")).toBe(true);

    room();
    await a.sync();
    expect(entryOf("content 1").movingTo, "not before an hour has passed").toBe(movingTo);
    later(1);
    await a.sync();
    expect(entryOf("content 1").cloudPath).toBe(movingTo);
    expect(entryOf("content 1").movingTo).toBeUndefined();
    expect(entryOf("content 1").movingBy).toBeUndefined();
    expect(listedExists("content 1")).toBe(true);
    expect(files()).toHaveLength(1);
  });

  it("stops at the first file when there is no room, and moves all of them later", async () => {
    const { a, tried, room } = await full(5);
    expect(tried).toHaveLength(1);
    room(); later(1);
    await a.sync();
    for (let i = 1; i <= 5; i++) {
      expect(listedExists(`content ${i}`)).toBe(true);
      expect(entryOf(`content ${i}`).movingTo).toBeUndefined();
    }
    expect(files()).toHaveLength(5);
  });

  it("the partial copy stays known when the settings change back", async () => {
    const { a } = await full();
    const { movingTo, cloudPath } = entryOf("content 1");
    itemType(a, "none");
    later(1);
    await a.sync();
    const entry = entryOf("content 1");
    expect(entry.cloudPath).toBe(cloudPath);
    expect(entry.movingTo).toBeUndefined();
    expect(Object.keys(entry.oldPaths)).toEqual([movingTo]);
    await cleanup(a);
    later(32);
    await cleanup(a);
    expect(files()).toEqual([`${FOLDER}/${cloudPath}`]);
    expect(listedExists("content 1")).toBe(true);
  });

  it("another device leaves an unfinished move alone, and a finished copy is not overwritten", async () => {
    const b = await createClient(cloud, "devB");
    await b.sync(); // the first sync looks at every file, and would complete the move
    const { a, room } = await full();
    const { movingTo, cloudPath } = entryOf("content 1");
    b.use();
    b.add("P1", "content 1");
    itemType(b, "itemtype");
    later(1);
    await b.sync();
    expect(entryOf("content 1")).toMatchObject({ cloudPath, movingTo });
    a.use(); room();
    // While this device sends the file again, the other one completes the move.
    const download = provider(a).download.bind(provider(a));
    provider(a).download = async (p: string, options: any) => {
      const data = await download(p, options);
      if (p.endsWith(cloudPath)) {
        const list = cloud.manifest();
        const entry = list.files[sha("content 1")];
        entry.cloudPath = movingTo; delete entry.movingTo; delete entry.movingBy;
        cloud.put(`${FOLDER}/${movingTo}`, "content 1");
        cloud.put(LIST, JSON.stringify(list));
      }
      return data;
    };
    const version = () => cloud.files.get(`${FOLDER}/${movingTo}`)!.version;
    const before = version();
    await a.sync();
    expect(version()).toBe(before + 1); // only the other device wrote it
    expect(listedExists("content 1")).toBe(true);
  });
});

describe("push", () => {
  async function pushed() {
    const a = await createClient(cloud, "devA");
    a.add("P1", "A one"); await changed(a, "P1"); await a.sync();
    return { a, before: cloud.paths() };
  }
  const MANIFEST = `${FOLDER}/manifest.json`;

  it("removes nothing when it is not certain that the new state was published", async () => {
    const { a, before } = await pushed();
    let published = false;
    cloud.fault = ({ op, path }) => {
      if (path !== MANIFEST) return;
      if (published) throw new Error("Network error");
      if (op === "PUT") return () => { published = true; throw new Error("Network error"); };
    };
    await expect(a.engine.pushToCloud()).rejects.toThrow("did not confirm");
    expect(published).toBe(true);
    const manifest = JSON.parse(new TextDecoder().decode(cloud.files.get(MANIFEST)!.data));
    expect(manifest.pushId).toBeTruthy();
    // The new state is live, so neither it nor the old one may go.
    const created = cloud.paths().filter(p => !before.includes(p));
    expect(created.some(p => p.includes("/snapshots/"))).toBe(true);
    for (const path of before) expect(cloud.files.has(path), path).toBe(true);
  });

  it("compares the content when the service reports no sizes", async () => {
    const { a, before } = await pushed();
    const info = provider(a).getFileInfo.bind(provider(a));
    provider(a).getFileInfo = async (p: string) => ({ ...await info(p), size: 0 });
    cloud.fault = ({ op, path }) => {
      if (op === "PUT" && path.includes("/snapshots/")) return () => {
        const file = cloud.files.get(path)!;
        file.data = file.data.slice(0, 5);
      };
    };
    await expect(a.engine.pushToCloud()).rejects.toThrow("Incomplete upload");
    for (const path of before) expect(cloud.files.has(path), path).toBe(true);
  });
});
