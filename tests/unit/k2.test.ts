// The tests of the second review (G-CRYPTO, round 2); what it only printed is now asserted.
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as folder from "../../src/modules/crypto/folder";
import * as fmt from "../../src/modules/crypto/format";
import { gated } from "../../src/modules/providers/cloud-gate";
import { encryptionForm } from "../../src/modules/ui/encryption-settings";
import { MemoryCloud, Profile, str, useDisk } from "./crypto-cloud";
const { createEncryptedFolder, usePlainFolder, folderRecord, continueUnencrypted, inspectFolder } = folder;
const PASS = "patru cuvinte fara legatura", F = "/ZotCloud", KEY = "webdav", LEGACY = "extensions.zotcloud.encryptData";
let cloud: MemoryCloud, a: Profile, b: Profile;
beforeEach(() => { vi.restoreAllMocks(); cloud = new MemoryCloud(); b = new Profile(); a = new Profile(); useDisk(); document.body.textContent = ""; });
const O = { settleMs: 5 };
const res = (p: Promise<any>) => p.then(() => "ok", (e: any) => e.message);

describe("claim left behind", () => {
  it.each([
    ["listing fails once after the claim", (n: any) => (op: string) => { if (op === "LIST" && cloud.files.size && !n.x++) throw new Error("503"); }],
    ["header PUT fails once", (n: any) => (op: string, p: string) => { if (op === "PUT" && p.endsWith("encryption.json") && !n.x++) throw new Error("503"); }],
    ["claim delete fails once", (n: any) => (op: string) => { if (op === "DELETE" && !n.x++) throw new Error("503"); }],
  ])("%s: the same user, alone, tries again", async (name, make) => {
    const p = cloud.provider({ atomic: false }); cloud.before = make({ x: 0 }) as any;
    const first = await res(createEncryptedFolder(p, KEY, F, PASS, PASS, O)); cloud.before = () => {};
    const kind = await inspectFolder(p, F).catch(e => e.message);
    const second = kind === "encrypted" ? await res(folder.joinEncryptedFolder(p, KEY, F, PASS)) : await res(createEncryptedFolder(p, KEY, F, PASS, PASS, O));
    const plain = await res(usePlainFolder(p, "dropbox", F));
    expect([first.includes("503"), second]).toEqual([true, "ok"]);
    expect(plain).toContain("folder-is-encrypted");
  });
});
it.each([2, 3, 5])("%i devices at once, server without conditional writes: one header, never replaced or deleted", async (n) => {
  let bad = 0; const tally: Record<string, number> = {};
  for (let round = 0; round < 12; round++) {
    cloud = new MemoryCloud(); const c = cloud; const ps = Array.from({ length: n }, () => {
      const p = c.provider({ atomic: false });
      for (const m of ["upload", "list", "download", "delete"]) { const f = p[m]; p[m] = async (...x: any[]) => { await new Promise(r => setTimeout(r, Math.random() * 8)); const y = await f(...x); await new Promise(r => setTimeout(r, Math.random() * 8)); return y; }; }
      p.writeVersioned = async (path: string, d: any) => { await p.upload(path, d); return "v"; }; return p; });
    const out = await Promise.all(ps.map((p, i) => res(createEncryptedFolder(p, `k${i}`, F, `${PASS} ${i}`, `${PASS} ${i}`, { settleMs: 30 }))));
    for (const o of out) tally[o] = (tally[o] || 0) + 1;
    const w = c.writes(); const heads = w.filter(x => x === `PUT ${F}/encryption.json`).length;
    const winners = out.filter(o => o === "ok").length;
    if (heads > 1 || w.includes(`DELETE ${F}/encryption.json`) || winners > 1 || (heads === 1 && winners !== 1)) bad++;
    if (c.paths().some(x => x.includes("claim"))) tally.claimLeft = (tally.claimLeft || 0) + 1;
  }
  expect(bad).toBe(0);
}, 60000);
it("listing that lags beyond the wait: what happens", async () => {
  const c = cloud; const mk = () => { const p = c.provider({ atomic: false }); const l = p.list; p.list = async (x: string) => (await l(x)).filter((f: any) => !f.name.includes("claim")); p.writeVersioned = async (q: string, d: any) => { await p.upload(q, d); return "v"; }; return p; };
  const out = await Promise.all([0, 1].map(i => res(createEncryptedFolder(mk(), `k${i}`, F, `${PASS} ${i}`, `${PASS} ${i}`, { settleMs: 20 }))));
  expect(out.filter(o => o === "ok").length).toBeLessThanOrEqual(1);
  expect(c.writes()).not.toContain(`DELETE ${F}/encryption.json`);
});

describe("decision per connection and folder", () => {
  beforeEach(() => { cloud.dirs.add(F); cloud.put(`${F}/manifest.json`, "{}"); });
  it("undecided: other folder, other connection, plain or encrypted, never unblocks", async () => {
    a.prefs.set(LEGACY, true); const old = gated(cloud.provider(), KEY, F); const w = () => res(old.upload(`${F}/s`, "MARKER"));
    expect(await w()).toContain("decide");
    await usePlainFolder(cloud.provider(), KEY, "/Other"); expect(await w()).toContain("decide");
    continueUnencrypted("dropbox", F); expect(await w()).toContain("decide");
    await createEncryptedFolder(cloud.provider(), KEY, "/New", PASS, PASS, O); expect(await w()).toContain("decide");
    expect(str(await old.download(`${F}/manifest.json`))).toBe("{}");
    expect(cloud.writes().filter(x => x.includes(`${F}/`))).toEqual([]);
    for (const same of ["ZotCloud", "/ZotCloud/", " /ZotCloud ", "//ZotCloud"]) { continueUnencrypted(KEY, same); expect(await res(gated(cloud.provider(), KEY, F).upload(`${F}/s`, "x"))).toBe("ok"); }
  });
  it("undecided, waiting for a slow server while the decision is made elsewhere", async () => {
    a.prefs.set(LEGACY, true); const c = cloud; const p = c.provider(); const old = gated(p, KEY, F);
    let go!: () => void; const held = new Promise<void>(r => { go = r; }); c.before = async (op, q) => { if (op === "GET" && q.endsWith("encryption.json")) await held; };
    const w = res(old.upload(`${F}/s`, "MARKER")); continueUnencrypted(KEY, F); await Promise.resolve();
    await createEncryptedFolder(new MemoryCloud().provider(), KEY, "/New", PASS, PASS, O); go();
    expect(await w).not.toBe("ok"); expect(c.writes()).toEqual([]);
  });
  it("same connection and folder name on another server, encrypted: the old plain gate stops", async () => {
    a.prefs.set(LEGACY, true); const old = gated(cloud.provider(), KEY, F);
    await createEncryptedFolder(new MemoryCloud().provider(), KEY, F, PASS, PASS, O);
    expect(await res(old.upload(`${F}/s`, "MARKER"))).not.toBe("ok"); expect(cloud.writes()).toEqual([]);
  });
  it("undo puts record and passphrase back; the old encrypted connection goes on", async () => {
    const c1 = new MemoryCloud(), p1 = c1.provider(); await createEncryptedFolder(p1, KEY, "/E", PASS, PASS, O);
    const before = [JSON.stringify(folderRecord(KEY)), a.logins.all().map((l: any) => l.password)];
    for (const tick of [true, false]) {
      document.body.textContent = ""; const f = encryptionForm(document, { ticked: tick }); document.body.append(f.element);
      if (tick) for (const id of ["zotcloud-passphrase", "zotcloud-passphrase-again"]) (document.getElementById(id) as any).value = "alta fraza lunga diferita";
      const { undo } = await f.prepare(new MemoryCloud().provider(), KEY, "/Z"); expect(JSON.stringify(folderRecord(KEY))).not.toBe(before[0]);
      await undo(); expect([JSON.stringify(folderRecord(KEY)), a.logins.all().map((l: any) => l.password)]).toEqual(before);
      expect(await res(gated(p1, KEY, "/E").upload("/E/x", "1"))).toBe("ok");
    }
  }, 20000);
  it("no record (older plaintext profile, option off) still works", async () => {
    expect(await res(gated(cloud.provider(), KEY, F).upload(`${F}/s`, "x"))).toBe("ok");
  });
  it("folder at the root of the storage with the old option", async () => {
    a.prefs.set(LEGACY, true); expect((() => { try { continueUnencrypted(KEY, "/"); return "ok"; } catch (e: any) { return e.message; } })()).toBe("ok");
  });
});
it("false refusals: ordinary names in a plaintext folder", async () => {
  cloud.dirs.add(F); const names = ["manifest.json", "attachments", "a".repeat(127), "a".repeat(129), "Smith_2020-" + "x".repeat(117) + ".pdf", "A title with spaces ".repeat(6) + "12345678", "encryption-claim.txt", "encryption-notes.json"];
  for (const n of names) cloud.put(`${F}/${n}`, "x"); expect(await res(usePlainFolder(cloud.provider(), KEY, F))).toBe("ok");
  cloud.put(`${F}/${"0123456789abcdef".repeat(8)}`, "x"); // a SHA-512 as a name
  expect(await res(gated(cloud.provider(), KEY, F).upload(`${F}/manifest.json`, "x"))).toBe("ok");
});
it("rollback: shown version accepted, older refused, a later current one wins", async () => {
  const p = cloud.provider(); await createEncryptedFolder(p, KEY, F, PASS, PASS, O); const g = gated(p, KEY, F); const v: Uint8Array[] = []; let path = "";
  for (const t of ["1", "2", "3"]) { await g.upload(`${F}/manifest.json`, t); path = cloud.paths().find(x => fmt.looksSealed(x.split("/").pop()!))!; v.push(cloud.get(path)); }
  cloud.put(path, v[1]); expect(await res(g.download(`${F}/manifest.json`))).toContain("rollback"); const shown = g.olderVersions;
  cloud.put(path, v[0]); expect(await res(g.download(`${F}/manifest.json`))).toContain("rollback");
  await g.acceptCurrentVersions(shown); expect(await res(g.download(`${F}/manifest.json`))).toContain("rollback");
  cloud.put(path, v[1]); expect(await res(g.download(`${F}/manifest.json`))).toContain("rollback"); await g.acceptCurrentVersions(); expect(str(await g.download(`${F}/manifest.json`))).toBe("2");
  expect(await res(g.upload(`${F}/manifest.json`, "4"))).toBe("ok"); expect(g.olderVersions).toEqual([]);
  cloud.put(path, v[2]); expect(await res(g.download(`${F}/manifest.json`))).toContain("rollback");
}, 20000);
