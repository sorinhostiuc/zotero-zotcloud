import { ENCRYPTED } from "./sealed-world";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changed, Client, Cloud, createClient, Fault, FOLDER, LIST, setClockOffset, sha } from "./file-world";

let cloud: Cloud;
const realSetTimeout = globalThis.setTimeout;
const GRACE = 30 * 24 * 60 * 60 * 1000;
afterEach(() => { setClockOffset(0); });
beforeEach(() => {
  cloud = new Cloud();
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms = 0, ...args: any[]) =>
    realSetTimeout(fn, ms >= 100 ? 0 : ms, ...args)) as any);
});

const FOREIGN = [`${FOLDER}/thesis.docx`, `${FOLDER}/attachments/holiday.jpg`, `${FOLDER}/changelog/notes.txt`,
  `${FOLDER}/snapshots/mine.json`, `${FOLDER}/photos/cat.jpg`];
/** What must be in the cloud whatever happens. */
const PRECIOUS = ["only in the cloud", "A one", "A two"];

/**
 * A cloud with data of two devices, files only the other one had, and files of
 * the user; and device A, which has items P1 and P2.
 */
async function scenario(): Promise<Client> {
  cloud = new Cloud();
  const b = await createClient(cloud, "devB");
  b.add("CLOUD", "only in the cloud"); await changed(b, "CLOUD");
  await b.engine.initialSync();
  await b.sync();
  for (const path of FOREIGN) cloud.put(path, `foreign ${path}`);
  const a = await createClient(cloud, "devA");
  a.add("P1", "A one"); await changed(a, "P1");
  await a.sync();
  a.items.delete("CLOUD");
  a.disk.delete("/data/storage/CLOUD/CLOUD.pdf");
  a.add("P2", "A two");
  cloud.resetCount();
  return a;
}

/** Nothing the user has may be gone, and the cloud must be usable by another device. */
async function expectNothingLost(context: string, has = ["only in the cloud", "A one"]): Promise<void> {
  const hashes = cloud.hashes();
  for (const content of has) expect(hashes.has(sha(content)), `${context}: ${content}`).toBe(true);
  for (const path of FOREIGN) expect(cloud.files.has(path), `${context}: ${path}`).toBe(true);
  const listed = cloud.manifest().files;
  for (const content of has) {
    const entry = listed[sha(content)];
    expect(entry, `${context}: ${content} is listed`).toBeTruthy();
    const paths = [entry.cloudPath, entry.movingTo].filter(Boolean).map(p => `${FOLDER}/${p}`);
    expect(paths.some(p => cloud.files.has(p)), `${context}: ${content} is where the list says`).toBe(true);
  }
  // There is always a full state: some snapshot or change log names P1.
  const state = [...cloud.files].filter(([p]) => /\/(changelog\/dev|snapshots\/\d)/.test(p) && !p.includes(".meta."));
  expect(state.some(([, f]) => new TextDecoder().decode(f.data).includes("P1")), `${context}: state`).toBe(true);
}

describe("Push local → Cloud", () => {
  it("P0 A-07/A-08: uploads first, removes last, keeps files only the cloud has and foreign files", async () => {
    const a = await scenario();
    const old = cloud.paths("/changelog/dev").concat(cloud.paths("/snapshots/1"));
    const plan = await a.engine.planPush();
    expect(plan.blockers).toEqual([]);
    expect(plan.attachmentsOnlyInCloud.map((f: any) => f.name)).toEqual(["CLOUD.pdf"]);
    expect(plan.connections[0].foreign).toEqual([...FOREIGN].sort((x, y) => x < y ? -1 : 1).map(p =>
      p.includes("/photos/") ? `${FOLDER}/photos/` : p).sort());
    cloud.resetCount();
    const summary = await a.engine.pushToCloud({ plan });
    expect(summary).toBe("Pushed local library to 1 provider(s)");
    await expectNothingLost("push", PRECIOUS);
    for (const path of old) expect(cloud.files.has(path), path).toBe(false);
    const firstDelete = cloud.log.findIndex(l => l.startsWith("DELETE"));
    expect(cloud.log.slice(firstDelete).filter(l => l.startsWith("PUT"))).toEqual([]);

    const c = await createClient(cloud, "devC");
    await c.engine.initialSync();
    expect(c.file("P1")).toBe("A one");
    expect(c.file("P2")).toBe("A two");
  });

  it("removes files only the cloud has when the user approved that list, and nothing else", async () => {
    const a = await scenario();
    await changed(a, "CLOUD", "delete"); // an absence alone is no deletion
    const plan = await a.engine.planPush();
    await a.engine.pushToCloud({ plan, deleteAttachments: true });
    // Only marked: another device may be about to use it.
    expect(cloud.hashes().has(sha("only in the cloud"))).toBe(true);
    await a.engine.executeCloudCleanup(await a.engine.planCloudCleanup());
    expect(cloud.hashes().has(sha("only in the cloud"))).toBe(true);
    setClockOffset(GRACE + 60000);
    await a.engine.executeCloudCleanup(await a.engine.planCloudCleanup());
    expect(cloud.hashes().has(sha("only in the cloud"))).toBe(false);
    expect(cloud.manifest().files[sha("only in the cloud")]).toBeUndefined();
    expect(cloud.manifest().purged[sha("only in the cloud")]).toBeTruthy();
    await expectNothingLost("approved", ["A one", "A two"]);
    await expect(a.engine.pushToCloud({ deleteAttachments: true })).rejects.toThrow("list the user has seen");
  });

  it("does nothing when the cloud changed after the confirmation", async () => {
    const a = await scenario();
    const plan = await a.engine.planPush();
    cloud.put(`${FOLDER}/changelog/devB/9999999999999-new.json`, "[]");
    const before = cloud.paths();
    await expect(a.engine.pushToCloud({ plan, deleteAttachments: true })).rejects.toThrow();
    expect(cloud.paths()).toEqual(before);
  });

  it.skipIf(ENCRYPTED)("does not replace what another device writes during the upload", async () => {
    const a = await scenario();
    cloud.fault = ({ op, path }) => {
      if (op === "PUT" && /P2-\w+\.pdf$/.test(path)) cloud.put(`${FOLDER}/changelog/devB/9999999999999-new.json`, "[]");
    };
    await expect(a.engine.pushToCloud()).rejects.toThrow();
    expect(cloud.log.filter(l => l.startsWith("DELETE") && !l.includes("devA") && !l.includes("snapshots"))).toEqual([]);
    expect(cloud.files.has(`${FOLDER}/changelog/devB/9999999999999-new.json`)).toBe(true);
    await expectNothingLost("concurrent");
  });

  it("refuses an incomplete inventory, an empty library, the root folder and a running sync", async () => {
    let a = await scenario();
    cloud.fault = ({ op, path }) => { if (op === "LIST" && path.endsWith("/snapshots")) throw new Error("HTTP 500"); };
    await expect(a.engine.planPush()).rejects.toThrow("500");
    await expect(a.engine.pushToCloud()).rejects.toThrow("500");
    await expect(a.engine.planDeleteCloudData()).rejects.toThrow("500");
    cloud.fault = () => {};
    a.engine._isSyncing = true;
    await expect(a.engine.pushToCloud()).rejects.toThrow("already in progress");
    await expect(a.engine.deleteAllCloudData()).rejects.toThrow("already in progress");
    expect((await a.engine.planPush()).blockers).toHaveLength(1);
    a.engine._isSyncing = false;
    a.items.clear();
    await expect(a.engine.pushToCloud()).rejects.toThrow("EMPTY");
    a = await scenario();
    a.engine.connections[0].cloudFolder = "/";
    await expect(a.engine.deleteAllCloudData()).rejects.toThrow();
    expect(cloud.log.filter(l => /^(PUT|DELETE)/.test(l))).toEqual([]);
    await expectNothingLost("refused");
  });

  const errors: Array<[string, (c: Client) => Error]> = [
    ["timeout", () => new Error("Network error: timeout")],
    ["401", c => new c.modules.errors.AuthRequiredError("HTTP 401")],
    ["403", c => new c.modules.errors.PermanentError("HTTP 403")],
    ["429", c => new c.modules.errors.RateLimitError("HTTP 429", 1)],
    ["500", () => new Error("HTTP 500")],
    ["507", c => new c.modules.errors.QuotaError("HTTP 507")],
    ["conflict", c => new c.modules.errors.ConflictError("x")],
  ];

  it.each(errors)("%s from any single request on loses nothing, and a later push completes", async (_name, make) => {
    let a = await scenario();
    await a.engine.pushToCloud();
    const total = cloud.requests;
    for (let n = 1; n <= total; n++) {
      a = await scenario();
      // From request n on, everything that request does keeps failing.
      let failing: string | null = null;
      cloud.fault = ({ op, path, n: now }) => {
        if (now === n) failing = `${op} ${path}`;
        if (failing === `${op} ${path}`) throw make(a);
      };
      let result = "";
      try { result = await a.engine.pushToCloud(); } catch (err) { result = `threw ${err}`; }
      const context = `${_name} at ${n} (${failing}) -> ${result}`;
      cloud.fault = () => {};
      await expectNothingLost(context);
      if (result.startsWith("Pushed") && !result.includes("(errors:")) {
        await expectNothingLost(context, PRECIOUS); // it said success, so it is one
      }
      await a.engine.pushToCloud();
      await expectNothingLost(`${context}, again`, PRECIOUS);
      expect(await a.engine.listInterruptedOperations(), context).toEqual([]);
    }
  });

  it.each(["before", "after"])("a crash %s any request loses nothing; the operation is recognised", async (when) => {
    let a = await scenario();
    await a.engine.pushToCloud();
    const total = cloud.requests;
    let resumed = 0, undone = 0;
    for (let n = 1; n <= total; n++) {
      for (const choice of ["resume", "abandon", "abandon without a list", "push"]) for (const joined of [false, true]) {
        a = await scenario();
        const kill = () => { a.kill(); throw new Error("killed"); };
        const fault: Fault = ({ n: now }) => { if (now === n) { if (when === "before") kill(); return kill; } };
        cloud.fault = fault;
        await a.engine.pushToCloud().catch(() => {});
        cloud.fault = () => {};
        const context = `crash ${when} request ${n}, ${choice}, ${joined ? "another device in between" : "alone"}`;
        await expectNothingLost(context);

        const others = ["only in the cloud", "A one"];
        if (joined) { // it uses a file that is there and adds one
          const c = await createClient(cloud, "devC");
          c.add("C1", "only in the cloud"); await changed(c, "C1");
          c.add("C2", "new on C"); await changed(c, "C2");
          await c.sync();
          others.push("new on C");
        }
        const before = cloud.paths();
        a = await a.restart();
        const [op] = await a.engine.listInterruptedOperations();
        cloud.log.length = 0;
        const deleted = () => cloud.log.filter(l => l.startsWith("DELETE")).map(l => l.slice(l.indexOf("/"))).sort();
        if (op && choice === "resume") {
          expect(await a.engine.resumeOperation(op), context).toContain("Nothing was removed");
          expect(deleted(), context).toEqual([]);
          for (const path of before) expect(cloud.files.has(path), `${context}: ${path}`).toBe(true);
          resumed++;
          await expectNothingLost(context, PRECIOUS);
        } else if (op && choice.startsWith("abandon")) {
          const plan = await a.engine.planAbandonOperation(op);
          expect(deleted(), context).toEqual([]);
          for (const path of plan.remove) expect(op.data.created, context).toContain(path);
          const { removed } = await a.engine.abandonOperation(op, choice === "abandon" ? plan : undefined);
          expect(removed, context).toEqual(choice === "abandon" ? plan.remove : []);
          expect(deleted(), context).toEqual([...removed].sort());
          expect(cloud.paths(), context).toEqual(before.filter(p => !removed.includes(p)));
          undone += removed.length;
        } else await a.engine.pushToCloud();
        await expectNothingLost(`${context}: done`, others);
        expect(await a.engine.listInterruptedOperations(), context).toEqual([]);
      }
    }
    expect(resumed).toBeGreaterThan(0);
    expect(undone).toBeGreaterThan(0);
  }, 600000);

  it("abandon keeps what other data refers to by now, also between the list and the confirmation", async () => {
    let a = await scenario();
    // A push writes a change log only for old versions, which do not read snapshots while syncing.
    const path = `${FOLDER}/manifest.json`, manifest = JSON.parse(new TextDecoder().decode(cloud.files.get(path)!.data));
    cloud.put(path, JSON.stringify({ ...manifest, devices: { ...manifest.devices, old: { name: "Office PC" } } }));
    const kill = () => { a.kill(); throw new Error("killed"); };
    cloud.fault = ({ op, path }) => { if (op === "PUT" && path.endsWith(".meta.json")) return kill; };
    await a.engine.pushToCloud().catch(() => {});
    cloud.fault = () => {};
    a = await a.restart();
    const [op] = await a.engine.listInterruptedOperations();
    const plan = await a.engine.planAbandonOperation(op);
    expect(plan.remove).toHaveLength(2);
    const log = plan.remove.find((p: string) => p.includes("/changelog/"))!;
    cloud.put(`${FOLDER}/snapshots/9999999999999.meta.json`, JSON.stringify({ batches: [log.slice(FOLDER.length + 1)] }));
    expect((await a.engine.planAbandonOperation(op)).kept).toMatchObject([{ path: log }]);
    const mine = plan.remove.filter((p: string) => p !== log);
    expect(await a.engine.abandonOperation(op, { ...plan, remove: [...plan.remove, LIST] }))
      .toEqual({ removed: mine, kept: [log, LIST] });
    expect(cloud.files.has(log)).toBe(true);
    expect(cloud.files.has(LIST)).toBe(true);
  });
});

describe("cloud cleanup", () => {
  it("lists erased items and old versions, and removes exactly those after the confirmation", async () => {
    const a = await createClient(cloud, "devA");
    for (const key of ["KEEP", "GONE", "TRASH", "EDIT"]) { a.add(key, `c ${key}`); await changed(a, key); }
    await a.sync();
    a.edit("EDIT", "edited");
    a.items.get("TRASH").deleted = true;
    await changed(a, "TRASH");
    a.items.delete("GONE");
    await changed(a, "GONE");
    await a.sync();
    for (const path of FOREIGN) cloud.put(path, "foreign");
    const plan = await a.engine.planCloudCleanup();
    expect(plan.connections[0].files.map((f: any) => [f.hash, f.reason]).sort()).toEqual([
      [sha("c GONE"), "item-removed"], [sha("c EDIT"), "old-version"],
    ].sort());
    expect(plan.connections[0].remove).toEqual([]);
    const before = cloud.paths();
    await expect(a.engine.executeCloudCleanup(plan)).resolves.toContain("2 file(s) are marked");
    expect(cloud.paths()).toEqual(before);
    setClockOffset(GRACE - 60000);
    expect((await a.engine.planCloudCleanup()).connections[0].remove).toEqual([]);
    setClockOffset(GRACE + 60000);
    const due = await a.engine.planCloudCleanup();
    expect(due.connections[0].remove).toHaveLength(2);
    await a.engine.executeCloudCleanup(due);
    const left = cloud.hashes();
    for (const content of ["c GONE", "c EDIT"]) expect(left.has(sha(content))).toBe(false);
    for (const content of ["c KEEP", "c TRASH", "edited"]) expect(left.has(sha(content))).toBe(true);
    for (const path of FOREIGN) expect(cloud.files.has(path)).toBe(true);
    await a.sync();
    expect(Object.keys(cloud.manifest().files)).toHaveLength(3); // tombstones: nothing comes back
  });

  it("aborts when the cloud changed, and keeps an entry that got a new owner", async () => {
    const a = await createClient(cloud, "devA");
    a.add("GONE", "same"); await changed(a, "GONE");
    await a.sync();
    a.items.delete("GONE"); await changed(a, "GONE");
    await a.sync();
    const plan = await a.engine.planCloudCleanup();
    const b = await createClient(cloud, "devB");
    b.add("NEW", "same"); await changed(b, "NEW");
    await b.sync();
    a.use();
    await expect(a.engine.executeCloudCleanup(plan)).rejects.toThrow();
    expect(cloud.hashes().has(sha("same"))).toBe(true);
    expect((await a.engine.planCloudCleanup()).connections[0].files).toEqual([]);
  });
});

describe("Delete cloud data", () => {
  it("removes ZotCloud's files only and restarts nothing by itself", async () => {
    const a = await scenario();
    const plan = await a.engine.planDeleteCloudData();
    expect(plan.connections[0].files).toHaveLength(2);
    await a.engine.deleteAllCloudData(plan);
    expect(cloud.paths()).toEqual([...FOREIGN].sort());
    expect(a.engine.syncTimer).not.toBeNull();
    a.engine.stopPeriodicSync();
    await a.engine.pushToCloud();
    expect(cloud.hashes().has(sha("A one"))).toBe(true);
  });

  it("A-22: reports exactly what is left; the rest goes only with a new list", async () => {
    const a = await scenario();
    cloud.fault = ({ op, path }) => {
      if (op === "DELETE" && path.endsWith(".pdf")) throw new a.modules.errors.PermanentError("HTTP 403");
    };
    await expect(a.engine.deleteAllCloudData()).rejects.toThrow(/2 old file\(s\) could not be removed/);
    a.engine.stopPeriodicSync();
    cloud.fault = () => {};
    const [op] = await a.engine.listInterruptedOperations();
    expect(op.data.remove).toHaveLength(4); // and the two lists that name them
    const left = cloud.paths();
    await expect(a.engine.resumeOperation(op)).rejects.toThrow("Nothing was removed");
    expect(cloud.paths()).toEqual(left);
    await a.engine.deleteAllCloudData(await a.engine.planDeleteCloudData());
    expect(cloud.paths()).toEqual([...FOREIGN].sort());
    expect(await a.engine.listInterruptedOperations()).toEqual([]);
  });

  it("a service that answers OK without deleting is found out", async () => {
    const a = await scenario();
    const remove = cloud.files.delete.bind(cloud.files);
    cloud.files.delete = (path: string) => path.endsWith(".pdf") ? true : remove(path);
    await expect(a.engine.deleteAllCloudData()).rejects.toThrow("still there");
    a.engine.stopPeriodicSync();
    expect(cloud.files.has(LIST)).toBe(true);
  });
});
