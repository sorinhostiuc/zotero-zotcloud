import { ENCRYPTED } from "./sealed-world";
import { afterEach, expect, it, vi } from "vitest";
import { Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";
import { MemoryCloud, str } from "./crypto-cloud";
import { fakeLogins } from "./credential-helpers";
const PASS = "patru cuvinte fara legatura";
const book = (t: string) => (i: any) => i.setField("title", t);
const titles = (c: Client) => Object.values(c.view().items).map((i: any) => i.title).sort();
afterEach(restoreClock);
const fix = (p: any) => { const l = p.list; p.list = async (x: string) => (await l(x)).map((f: any) => ({ ...f, path: f.path.replace("/server/prefix", "") })); return p; };
async function computer(name: string, cloud: Cloud) {
  const c: any = new Client(name, cloud); await c.start();
  c.folder = await import("../../src/modules/crypto/folder"); c.errors = await import("../../src/modules/utils/errors");
  c.logins = fakeLogins(10);
  c.on = () => { c.use(); (globalThis as any).Services.logins = c.logins; return c; };
  c.sync = () => { c.on(); return sync(c); };
  return c;
}
it.skipIf(ENCRYPTED)("K-01 engine: EXPECTED no write to the old plain folder when the new connection could not be completed", async () => {
  const cloud = new Cloud(); const a = await computer("A", cloud);
  a.on(); await connect(a); a.prefs.set("extensions.zotcloud.encryptData", true);
  a.on(); await newItem(a, "book", book("SECRET after the promise")); await a.sync();
  cloud.log = []; expect(await a.sync()).toBe(false);
  expect(cloud.log.filter(l => / (PUT|DELETE|MKDIR|MOVE|COPY) /.test(l))).toEqual([]);
  expect([...cloud.files.values()].some(v => v.includes("SECRET"))).toBe(false);
  a.on(); await a.folder.createEncryptedFolder(new MemoryCloud().provider({ errors: a.errors }), "webdav", "/New", PASS, PASS);
  // provider.persist() throws here -> addProvider() is never reached; the periodic sync goes on
  await a.sync();
  console.log("K01 writes", cloud.log.filter(l => / (PUT|DELETE|MKDIR|MOVE|COPY) /.test(l)), "secret in cloud:", [...cloud.files.values()].some(v => v.includes("SECRET")));
  expect([...cloud.files.values()].some(v => v.includes("SECRET"))).toBe(false);
});
it.skipIf(ENCRYPTED)("K-01b engine: EXPECTED a sync already running does not upload to the old folder once the new one is connected", async () => {
  const cloud = new Cloud(); const a = await computer("A", cloud);
  a.on(); await connect(a); a.prefs.set("extensions.zotcloud.encryptData", true);
  a.on(); await newItem(a, "book", book("SECRET after the promise")); await a.sync(); cloud.log = [];
  let done = false;
  a.onRequest = async (m: string) => {
    if (done || m !== "GET") return; done = true;
    const p = new MemoryCloud().provider({ errors: a.errors });
    await a.folder.createEncryptedFolder(p, "webdav", "/New", PASS, PASS); a.app.engine.addProvider("webdav", p, "/New");
  };
  await a.sync();
  console.log("K01b connected during sync:", done, "writes", cloud.log.filter(l => / (PUT|DELETE|MKDIR|MOVE|COPY) /.test(l)));
  expect(done).toBe(true);
  expect([...cloud.files.values()].some(v => v.includes("SECRET"))).toBe(false);
});
it.skipIf(ENCRYPTED)("K-04 engine: one damaged change file of another device; plain and encrypted", async () => {
  const run = async (enc: boolean) => {
    const mem = new MemoryCloud(); const cs: any[] = [];
    for (const n of ["A", "B"]) {
      const c = await computer(n, new Cloud()); c.on(); const p = fix(mem.provider({ errors: c.errors }));
      if (enc) { if (n === "A") await c.folder.createEncryptedFolder(p, "webdav", "/Z", PASS, PASS); else await c.folder.joinEncryptedFolder(p, "webdav", "/Z", PASS); }
      c.app.engine.addProvider("webdav", p, "/Z"); await c.app.engine.initialSyncForConnection("webdav"); cs.push(c);
    }
    const [a, b] = cs;
    const before = new Set(mem.paths()); a.on(); await newItem(a, "book", book("one")); await a.sync();
    const added = mem.paths().filter(p => !before.has(p)); const dmg = added[0];
    mem.put(dmg, mem.get(dmg).slice(0, -5));
    a.on(); await newItem(a, "book", book("two")); await a.sync();
    b.on(); await newItem(b, "book", book("from B")); const first = await b.sync(), second = await b.sync(); await a.sync();
    const r = { enc, damaged: dmg.slice(0, 40), first, second, b: titles(b), a: titles(a), notices: b.app.transferMonitor.getState().notices.map((n: any) => n.text.slice(0, 160)) };
    // a third device that joins
    const c = await computer("C", new Cloud()); c.on(); const p = fix(mem.provider({ errors: c.errors })); let join = "ok";
    if (enc) await c.folder.joinEncryptedFolder(p, "webdav", "/Z", PASS);
    c.app.engine.addProvider("webdav", p, "/Z");
    await newItem(c, "book", book("from C")); try { await c.app.engine.initialSyncForConnection("webdav"); } catch (e: any) { join = e.message; }
    const cs2 = await c.sync(); await a.sync();
    return { ...r, kept: mem.files.has(dmg), join, cSync: cs2, c: titles(c), aSeesC: titles(a).includes("from C") };
  };
  const [plain, encrypted] = [await run(false), await run(true)];
  for (const r of [plain, encrypted]) {
    // Joined, its own changes were sent, and everything but the damaged file arrived. The file is reported and stays.
    expect(r.aSeesC).toBe(true);
    expect(r.c).toEqual(["from B", "from C", "two"]);
    expect(r.notices.join()).toMatch(/damaged|Not a valid/);
    expect(r.kept).toBe(true);
  }
  expect(encrypted.join).toContain("zotcloud-enc-damaged-stored");
}, 60000);
