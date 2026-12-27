import { ENCRYPTED } from "./sealed-world";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bytes, changed, Client, Cloud, createClient, FOLDER, LIST, sha } from "./file-world";

let cloud: Cloud;
let a: Client;
beforeEach(async () => {
  cloud = new Cloud();
  a = await createClient(cloud, "devA");
  // Retries within one run wait for seconds; time is not what is tested.
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms = 0, ...args: any[]) =>
    realSetTimeout(fn, ms >= 100 ? 0 : ms, ...args)) as any);
});
const realSetTimeout = globalThis.setTimeout;

const files = () => cloud.manifest().files;
const entryFor = (content: string) => files()[sha(content)];

describe("upload queue", () => {
  it("uploads, verifies, lists and announces", async () => {
    a.add("P1", "one");
    await changed(a, "P1");
    await a.sync();
    expect(entryFor("one").itemKeys).toEqual(["P1"]);
    expect(cloud.hashes().has(sha("one"))).toBe(true);
    expect(a.uploads()).toEqual([]);
  });

  it.skipIf(ENCRYPTED)("a failed upload stays queued, other files go on, Retry failed sends it and tells the others", async () => {
    const { PermanentError } = a.modules.errors;
    a.add("P1", "one"); a.add("P2", "two");
    await changed(a, "P1"); await changed(a, "P2");
    cloud.fault = ({ op, path }) => {
      if (op === "PUT" && path.includes("P1")) throw new PermanentError("HTTP 413");
    };
    await a.sync();
    expect(entryFor("two")).toBeTruthy();
    expect(a.uploads()).toMatchObject([{ itemKey: "P1", permanent: 1, lastError: "HTTP 413" }]);
    expect(a.monitor.getState().failures).toHaveLength(1);

    cloud.fault = () => {};
    cloud.resetCount();
    await a.sync(); // permanent: not tried again by itself
    expect(cloud.log.filter(l => l.startsWith("PUT") && l.includes("P1"))).toEqual([]);

    await a.sync({ manual: true, retryFailed: true });
    expect(entryFor("one")).toBeTruthy();
    expect(a.uploads()).toEqual([]);
    expect(a.monitor.getState().failures).toEqual([]);

    const b = await createClient(cloud, "devB");
    await b.sync();
    expect(b.file("P1")).toBe("one");
    expect(b.file("P2")).toBe("two");
  });

  it("a new version of the file clears a permanent error", async () => {
    const { PermanentError } = a.modules.errors;
    a.add("P1", "one");
    await changed(a, "P1");
    await a.engine.syncNow();
    a.edit("P1", "two");
    cloud.fault = ({ op, path }) => { if (op === "PUT" && path.includes(".pdf")) throw new PermanentError("413"); };
    await a.sync();
    expect(a.uploads()[0].permanent).toBe(1);
    cloud.fault = () => {};
    a.edit("P1", "three");
    await a.sync();
    expect(a.uploads()).toEqual([]);
    expect(entryFor("three").supersedes.P1).toEqual([sha("one")]);
  });

  it("an upload that arrives truncated is not a success", async () => {
    a.add("P1", "complete content");
    await changed(a, "P1");
    const put = cloud.put.bind(cloud);
    cloud.put = (path, data) => put(path, path.endsWith(".pdf") ? (data as Uint8Array).slice(0, 4) : data);
    await a.sync();
    expect(files()).toEqual({});
    expect(a.uploads()[0].lastError).toContain("Incomplete upload");
    cloud.put = put;
    await a.sync({ manual: true, retryFailed: true });
    expect(cloud.hashes().has(sha("complete content"))).toBe(true);
  });

  it("never overwrites a file it does not know", async () => {
    cloud.put(`${FOLDER}/attachments/P1.pdf`, "somebody else's");
    a.add("P1", "one"); a.add("p1", "case only");
    await changed(a, "P1"); await changed(a, "p1");
    await a.sync();
    const contents = cloud.hashes();
    for (const content of ["somebody else's", "one", "case only"]) expect(contents.has(sha(content))).toBe(true);
    const lower = cloud.paths("attachments/").map(p => p.toLowerCase());
    expect(new Set(lower).size).toBe(lower.length);
  });

  it("continues after a crash between any two requests, without losing or repeating files", async () => {
    // How many requests does the whole sync take?
    for (const key of ["P1", "P2", "P3"]) { a.add(key, `content ${key}`); await changed(a, key); }
    await a.sync();
    const total = cloud.requests;
    expect(total).toBeGreaterThan(8);

    for (let n = 1; n <= total; n++) {
      cloud = new Cloud();
      let c = await createClient(cloud, "devA");
      for (const key of ["P1", "P2", "P3"]) { c.add(key, `content ${key}`); await changed(c, key); }
      cloud.fault = request => {
        if (request.n !== n) return;
        return () => { c.kill(); throw new Error("killed"); }; // the server did it, the answer is lost
      };
      await c.sync().catch(() => {});
      cloud.fault = () => {};
      // Zotero has the items, but the events in memory may be lost with the process.
      c = await c.restart();
      await c.sync();
      await c.sync();
      expect(c.uploads(), `crash at ${n}`).toEqual([]);
      const listed = Object.keys(files()).sort();
      expect(listed, `crash at ${n}`).toEqual(["P1", "P2", "P3"].map(k => sha(`content ${k}`)).sort());
      expect(cloud.paths(".pdf"), `crash at ${n}`).toHaveLength(3);
    }
  });
});

describe("attachment manifest", () => {
  it("A-09: two devices writing at the same time keep each other's entries", async () => {
    const b = await createClient(cloud, "devB");
    a.use(); a.add("PA", "from A"); await changed(a, "PA");
    b.use(); b.add("PB", "from B"); await changed(b, "PB");
    await b.sync();
    a.use();
    let interfered = false;
    cloud.fault = ({ op, path }) => {
      if (op !== "PUT" || path !== LIST || interfered) return;
      interfered = true; // another device writes between our read and our write
      const manifest = cloud.manifest();
      manifest.files[sha("late")] = { originalName: "late.pdf", size: 4, cloudPath: "attachments/late.pdf", itemKeys: ["L"] };
      cloud.put(LIST, JSON.stringify(manifest));
    };
    await a.sync();
    expect(Object.keys(files()).sort()).toEqual([sha("from A"), sha("from B"), sha("late")].sort());
  });

  it("a service without version checks (Drive, pCloud): a lost write is noticed and repeated", async () => {
    Object.defineProperty(a.engine.getProvider(), "atomicVersions", { value: false });
    a.add("P1", "one"); await changed(a, "P1");
    let done = false;
    cloud.fault = ({ op, path }) => {
      if (op !== "PUT" || path !== LIST || done) return;
      done = true;
      // Another device writes right after us, over our version.
      return () => cloud.put(LIST, JSON.stringify({ files: { [sha("late")]: { originalName: "l.pdf", size: 4, cloudPath: "attachments/l.pdf" } } }));
    };
    await a.sync();
    expect(Object.keys(files()).sort()).toEqual([sha("one"), sha("late")].sort());
  });

  it("puts back entries that a 0.1.11 device erased", async () => {
    a.add("P1", "one"); await changed(a, "P1");
    await a.sync();
    cloud.put(LIST, JSON.stringify({ files: { [sha("old peer")]: { originalName: "x.pdf", size: 8, cloudPath: "attachments/x.pdf" } } }));
    a.add("P2", "two"); await changed(a, "P2");
    await a.sync();
    expect(Object.keys(files()).sort()).toEqual([sha("one"), sha("two"), sha("old peer")].sort());
  });

  it("C-08: many files need few manifest writes", async () => {
    for (let i = 0; i < 60; i++) { a.add(`K${i}`, `file ${i}`); await changed(a, `K${i}`); }
    await a.sync();
    expect(Object.keys(files())).toHaveLength(60);
    expect(cloud.log.filter(l => l === `PUT ${LIST}`).length).toBeLessThanOrEqual(4);
  });

  it("a damaged manifest is not replaced", async () => {
    a.add("P1", "one"); await changed(a, "P1");
    cloud.put(LIST, "<html>login</html>");
    await a.sync();
    expect(cloud.files.get(LIST)!.data).toEqual(bytes("<html>login</html>"));
    expect(a.uploads()).toHaveLength(1);
  });

  for (const joined of [false, true]) {
    it(`moved to another folder ${joined ? "in use" : "that is empty"} with a paper in the Trash: its file follows once restored`, async () => {
      const paper = a.add("BOOK", undefined, { isAttachment: () => false, isRegularItem: () => true });
      a.add("P1", "one", { parentKey: "BOOK", parentItem: paper }); a.add("P2", "two");
      await changed(a, "BOOK"); await changed(a, "P1"); await changed(a, "P2");
      await a.sync();
      expect(entryFor("one")).toBeTruthy();
      paper.deleted = true;
      await changed(a, "BOOK"); await a.sync();

      cloud.files.clear(); cloud.dirs.clear(); // what the other server has
      if (joined) {
        const c = await createClient(cloud, "devC");
        c.add("P3", "three"); await changed(c, "P3");
        await c.sync();
      }
      a.use();
      await a.engine.initialSyncForConnection("webdav");
      expect(entryFor("two")).toBeTruthy();
      paper.deleted = false;
      await changed(a, "BOOK"); await a.sync(); await a.sync();
      expect(entryFor("one")?.itemKeys).toEqual(["P1"]);
      expect(entryFor("one").removedAt).toBeUndefined();
      expect(cloud.hashes().has(sha("one"))).toBe(true);
    });
  }

  it("erasing an item marks its file and keeps it; restoring it removes the mark", async () => {
    a.add("P1", "one"); await changed(a, "P1");
    await a.sync();
    a.items.get("P1").deleted = true;
    await changed(a, "P1");
    await a.sync();
    expect(entryFor("one").removedAt).toBeTruthy();
    expect(cloud.hashes().has(sha("one"))).toBe(true);
    a.items.get("P1").deleted = false;
    await changed(a, "P1");
    await a.sync();
    expect(entryFor("one").removedAt).toBeUndefined();
  });

  it.skipIf(ENCRYPTED)("A-13: trash and undo before the next sync leaves the file alone", async () => {
    a.add("P1", "one"); await changed(a, "P1");
    await a.sync();
    await changed(a, "P1");
    await changed(a, "P1");
    await a.sync();
    expect(entryFor("one").removedAt).toBeUndefined();
    expect(cloud.paths(`P1-${sha("one").slice(0, 8)}.pdf`)).toHaveLength(1);
  });
});

describe("changed files (A-18)", () => {
  let b: Client;
  beforeEach(async () => {
    a.add("P1", "v1"); await changed(a, "P1");
    await a.sync();
    b = await createClient(cloud, "devB");
    await b.sync();
    expect(b.file("P1")).toBe("v1");
  });

  it("an edit outside Zotero reaches the other device, in both directions", async () => {
    a.edit("P1", "v2");
    await a.sync();
    await b.sync();
    expect(b.file("P1")).toBe("v2");
    b.edit("P1", "v3");
    await b.sync();
    await a.sync();
    expect(a.file("P1")).toBe("v3");
    expect(cloud.hashes().has(sha("v1"))).toBe(true); // older versions stay until a cleanup
  });

  it("edits on both devices keep both versions, and the user decides", async () => {
    a.edit("P1", "from A");
    b.edit("P1", "from B");
    await a.sync();
    await b.sync();
    expect(b.file("P1")).toBe("from B");
    await b.sync();
    const conflicts = await b.engine.listFileConflicts();
    expect(conflicts).toHaveLength(1);
    expect(cloud.hashes().has(sha("from A"))).toBe(true);

    await b.engine.resolveFileConflict(conflicts[0].id, "remote");
    expect(b.file("P1")).toBe("from A");
    expect(cloud.hashes().has(sha("from B"))).toBe(true);
    expect(await b.engine.listFileConflicts()).toEqual([]);
    await a.sync();
    expect(a.file("P1")).toBe("from A");
  });

  it("choosing the local version sends it everywhere", async () => {
    a.edit("P1", "from A"); b.edit("P1", "from B");
    await a.sync(); await b.sync(); await b.sync();
    const [conflict] = await b.engine.listFileConflicts();
    await b.engine.resolveFileConflict(conflict.id, "local");
    await b.sync();
    await a.sync();
    expect(b.file("P1")).toBe("from B");
    expect(a.file("P1")).toBe("from B");
  });

  it("keeping both adds the other version as its own attachment", async () => {
    a.edit("P1", "from A"); b.edit("P1", "from B");
    await a.sync(); await b.sync(); await b.sync();
    const [conflict] = await b.engine.listFileConflicts();
    await b.engine.resolveFileConflict(conflict.id, "both");
    expect([...b.items.keys()].map(k => b.file(k)).sort()).toEqual(["from A", "from B"]);
  });
});

describe("missing files (P0-03)", () => {
  let b: Client;
  beforeEach(async () => {
    for (const key of ["P1", "P2"]) { a.add(key, `content ${key}`); await changed(a, key); }
    await a.sync();
    b = await createClient(cloud, "devB");
    await b.sync();
  });

  it("a file removed from the disk is listed, not downloaded, until the user asks", async () => {
    b.disk.delete("/data/storage/P1/P1.pdf");
    cloud.resetCount();
    await b.sync();
    await b.sync();
    expect(b.file("P1")).toBeNull();
    expect(cloud.log.filter(l => l.startsWith("GET") && l.endsWith(".pdf"))).toEqual([]);
    const missing = await b.engine.listMissingFiles();
    expect(missing).toMatchObject([{ itemKey: "P1", reason: "removed-here", inCloud: true, size: 10 }]);
    expect(entryFor("content P1").removedAt).toBeUndefined(); // an absence is not a deletion

    const result = await b.engine.recoverMissingFiles([missing[0].id]);
    expect(result).toMatchObject({ total: 1, done: 1, failed: 0 });
    expect(b.file("P1")).toBe("content P1");
  });

  it("the upgrade reports files missed by earlier versions and downloads none", async () => {
    const c = await createClient(cloud, "devC");
    c.add("P1"); c.add("P2"); // in the library, files never arrived
    c.engine.state.mergeClock({ devA: 99 });
    c.prefs.set("extensions.zotcloud.providers", JSON.stringify(
      [{ key: "webdav", type: "webdav", cloudFolder: FOLDER, lastSyncedTimestamp: 5, enabled: true }]));
    await c.sync();
    expect(c.file("P1")).toBeNull();
    expect(c.monitor.getState().notices.some((n: any) => n.info)).toBe(true);
    expect((await c.engine.listMissingFiles()).map((f: any) => f.reason)).toEqual(["never-downloaded", "never-downloaded"]);
  });

  it("a linked file is reported as linked and its path is never changed", async () => {
    b.items.get("P1").attachmentLinkMode = 2;
    b.items.get("P1").linkedPath = "/media/usb/P1.pdf";
    await b.engine.forceFullSync();
    await b.sync();
    expect(b.items.get("P1").linkedPath).toBe("/media/usb/P1.pdf");
    expect(b.items.get("P1").attachmentFilename).toBe("P1.pdf");
    expect(await b.engine.listMissingFiles()).toMatchObject([{ itemKey: "P1", reason: "linked", inCloud: false }]);
    expect(entryFor("content P1").removedAt).toBeUndefined();
  });

  it.skipIf(ENCRYPTED)("wrong content never becomes the file", async () => {
    const c = await createClient(cloud, "devC");
    const [path] = cloud.paths(`P1-${sha("content P1").slice(0, 8)}.pdf`);
    const good = cloud.files.get(path)!;
    cloud.files.set(path, { data: bytes("<html>error</html>"), version: 9 });
    await c.sync();
    expect(c.file("P1")).toBeNull();
    expect(c.file("P2")).toBe("content P2");
    expect([...c.disk.keys()].filter(p => p.includes(".part"))).toEqual([]);
    cloud.files.set(path, good);
    await c.sync({ manual: true, retryFailed: true });
    expect(c.file("P1")).toBe("content P1");
  });
});

it("web snapshots travel with their other files", async () => {
  const item = a.add("W1", "<html>page</html>", { attachmentLinkMode: 1, attachmentFilename: "page.html" });
  a.disk.set("/data/storage/W1/style.css", { data: bytes("css"), mtime: 1 });
  a.disk.set("/data/storage/W1/img/a.png", { data: bytes("png"), mtime: 1 });
  a.disk.set("/data/storage/W1/.zotero-ft-cache", { data: bytes("cache"), mtime: 1 });
  expect(item.attachmentLinkMode).toBe(1);
  await changed(a, "W1");
  await a.sync();
  const entry = entryFor("<html>page</html>");
  expect(entry.companions.W1.map((c: any) => c.name).sort()).toEqual(["img/a.png", "style.css"]);
  expect(entry.cloudPath).toMatch(/\.html$/); // what 0.1.11 reads is unchanged

  const b = await createClient(cloud, "devB");
  b.add("W1", undefined, { attachmentLinkMode: 1, attachmentFilename: "page.html" });
  await b.engine.forceFullSync();
  expect(b.file("W1")).toBe("<html>page</html>");
  expect(b.disk.has("/data/storage/W1/img/a.png")).toBe(true);
  expect(b.disk.has("/data/storage/W1/style.css")).toBe(true);
});

it.skipIf(ENCRYPTED)("one file can be cancelled while the others go on", async () => {
  for (const key of ["P1", "P2", "P3"]) { a.add(key, `c ${key}`); await changed(a, key); }
  cloud.fault = ({ op, path }) => {
    if (op !== "PUT" || !path.includes("P2")) return;
    a.monitor.cancelFile(a.monitor.getState().active.find((f: any) => f.name === "P2").id);
  };
  await a.sync();
  expect(Object.keys(files())).toHaveLength(2);
  expect(a.uploads()).toMatchObject([{ itemKey: "P2", permanent: 1 }]);
  cloud.fault = () => {};
  await a.sync({ manual: true, retryFailed: true });
  expect(Object.keys(files())).toHaveLength(3);
});
