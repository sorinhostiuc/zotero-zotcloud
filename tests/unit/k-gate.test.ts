import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, hkdfSync, pbkdf2Sync, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { transferMonitor } from "../../src/modules/core/transfer-monitor";
import { createEncryptedFolder, folderRecord, joinEncryptedFolder, inspectFolder } from "../../src/modules/crypto/folder";
import * as fmt from "../../src/modules/crypto/format";
import { gated } from "../../src/modules/providers/cloud-gate";
import { encryptionForm, encryptionStatus } from "../../src/modules/ui/encryption-settings";
import { MemoryCloud, Profile, disk, str, useDisk, utf8 } from "./crypto-cloud";
const PASS = "patru cuvinte fara legatura", F = "/ZotCloud", KEY = "webdav", LEGACY = "extensions.zotcloud.encryptData";
let cloud: MemoryCloud, a: Profile, b: Profile;
beforeEach(() => { vi.restoreAllMocks(); cloud = new MemoryCloud(); b = new Profile(); a = new Profile(); useDisk(); document.body.textContent = ""; });
const make = async (o = {}) => { const p = cloud.provider(o); await createEncryptedFolder(p, KEY, F, PASS, PASS, { settleMs: 0 }); return { p, gate: gated(p, KEY, F) }; };

// own implementation, only from the specification text
function ref(header: string, pass: string) {
  const h = JSON.parse(header), id = Buffer.from(h.folderId, "base64");
  const root = pbkdf2Sync(Buffer.from(pass.normalize("NFKC")), Buffer.from(h.kdf.salt, "base64"), h.kdf.iterations, 32, "sha256");
  const k = (p: string) => Buffer.from(hkdfSync("sha256", root, id, "zotcloud/v1/" + p, 32));
  return { id, content: k("content"), mac: k("name-mac"), enc: k("name-enc"), check: k("check"), h };
}
function refName(k: any, parent: string, name: string) {
  const n = Buffer.from(name), need = n.length + 1;
  const size = need <= 80 ? 80 : need <= 112 ? 112 : need <= 144 ? 144 : 160;
  const pad = Buffer.alloc(size); n.copy(pad); pad[n.length] = 0x80;
  const tag = createHmac("sha256", k.mac).update(Buffer.concat([Buffer.from(parent), Buffer.from([0]), pad])).digest().subarray(0, 16);
  const c = createCipheriv("aes-256-ctr", k.enc, tag);
  return Buffer.concat([tag, c.update(pad)]).toString("base64url");
}
function refOpen(k: any, path: string, all: Buffer) {
  const C = 1048576, head = all.subarray(0, 52), out: Buffer[] = [], ivs: string[] = [];
  const key = Buffer.from(hkdfSync("sha256", k.content, head.subarray(8, 40), "zotcloud/v1/object", 32));
  const n = Math.ceil((all.length - 52) / (C + 16));
  for (let i = 0; i < n; i++) {
    const piece = all.subarray(52 + i * (C + 16), Math.min(all.length, 52 + (i + 1) * (C + 16)));
    const iv = Buffer.from(head.subarray(40, 52)); iv.writeUInt32BE((iv.readUInt32BE(8) ^ i) >>> 0, 8);
    const num = Buffer.alloc(5); num.writeUInt32BE(i, 0); num[4] = i === n - 1 ? 1 : 0;
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(Buffer.concat([Buffer.from("zotcloud/v1/chunk\0"), k.id, num, head, Buffer.from(path)]));
    d.setAuthTag(piece.subarray(-16)); out.push(d.update(piece.subarray(0, -16)), d.final()); ivs.push(iv.toString("hex"));
  }
  const p = Buffer.concat(out); return { seq: Number(p.readBigUInt64BE(0)), size: Number(p.readBigUInt64BE(8)), content: p.subarray(16), ivs };
}

describe("format, own check", () => {
  it("fixture and fresh header, names, objects match node:crypto", async () => {
    const fx = JSON.parse((await import("node:fs")).readFileSync("tests/unit/fixtures/encryption-v1.json", "utf8"));
    const k = ref(fx.header, fx.passphrase);
    const params = JSON.stringify([k.h.format, k.h.version, k.h.folderId, k.h.kdf.name, k.h.kdf.salt, k.h.kdf.iterations]);
    expect(createHmac("sha256", k.check).update(params).digest("base64")).toBe(k.h.check);
    for (const n of fx.names) expect(refName(k, n.parent, n.name)).toBe(n.stored);
    const o = refOpen(k, fx.small.path, Buffer.from(fx.small.stored, "base64"));
    expect([o.seq, o.content.toString("base64")]).toEqual([fx.small.sequence, fx.small.content]);
    const { text, keys } = await fmt.createHeader("ﬁrst ＡＢＣ é long phrase");
    const r = ref(text, "first ABC e\u0301 long phrase");
    for (const n of ["a", "x".repeat(79), "x".repeat(80), "ș".repeat(55), "y".repeat(143), "z".repeat(159)]) {
      const s = await fmt.sealName(keys, "p/q", n);
      expect(s).toBe(refName(r, "p/q", n)); expect(await fmt.openName(keys, "p/q", s)).toBe(n);
    }
    for (const size of [0, 1, fmt.CHUNK - 17, fmt.CHUNK - 16, fmt.CHUNK - 15, 3 * fmt.CHUNK - 16, 3 * fmt.CHUNK]) {
      const data = new Uint8Array(size).fill(7);
      const s = await fmt.sealBytes(keys, "p/ș", 9, data);
      expect(s.length).toBe(fmt.storedSize(size)); expect(fmt.contentSize(s.length)).toBe(size);
      const o2 = refOpen(r, "p/ș", Buffer.from(s));
      expect([o2.seq, o2.size, o2.content.equals(Buffer.from(data)), new Set(o2.ivs).size === o2.ivs.length]).toEqual([9, size, true, true]);
      for (const bad of [s.subarray(0, s.length - 1), s.subarray(0, Math.max(0, s.length - fmt.CHUNK - 16)), Buffer.concat([s, Buffer.alloc(17)]), Buffer.concat([s, s.subarray(52)])]) {
        await expect(fmt.openBytes(keys, "p/ș", new Uint8Array(bad))).rejects.toThrow("damaged");
      }
      if (size > 2 * fmt.CHUNK) { // reorder
        const w = fmt.CHUNK + 16, x = new Uint8Array(s); x.set(s.subarray(52 + w, 52 + 2 * w), 52); x.set(s.subarray(52, 52 + w), 52 + w);
        await expect(fmt.openBytes(keys, "p/ș", x)).rejects.toThrow("damaged");
      }
    }
  }, 60000);
  it("KDF bounds and time of the maximum", async () => {
    const { text } = await fmt.createHeader("some long enough phrase");
    for (const it of [1, 599_999, 10_000_001, 1e12, "600000", 6e5 + .5]) { const h = JSON.parse(text); h.kdf.iterations = it; expect(() => fmt.parseHeader(JSON.stringify(h))).toThrow("kdf"); }
    const h = JSON.parse(text); h.kdf.iterations = 10_000_000; const t = performance.now();
    expect(await fmt.openHeader(JSON.stringify(h), "some long enough phrase")).toBeNull();
    console.log("10M iterations ms", Math.round(performance.now() - t));
  }, 60000);
});

it("K retry: every attempt has a new salt and nonce", async () => {
  const { gate } = await make(); cloud.received = []; let n = 0;
  cloud.before = (op) => { if (op === "PUT" && n++ < 1) { throw new Error("503"); } };
  await expect(gate.upload(`${F}/a`, "x")).rejects.toThrow(); await gate.upload(`${F}/a`, "x"); await gate.upload(`${F}/a`, "x");
  const heads = cloud.received.filter(r => str(r).startsWith("ZCLENC")).map(r => Buffer.from(r.subarray(8, 52)).toString("hex"));
  expect(new Set(heads).size).toBe(heads.length);
});

describe("K-01 undecided legacy profile", () => {
  it("control: undecided refuses", async () => {
    cloud.put(`${F}/manifest.json`, "{}"); cloud.dirs.add(F); a.prefs.set(LEGACY, true);
    const old = gated(cloud.provider(), KEY, F);
    await expect(old.upload(`${F}/secret`, "MARKER")).rejects.toThrow("decide");
  });
  it("EXPECTED: still refuses while a new encrypted folder is being connected", async () => {
    cloud.put(`${F}/manifest.json`, "{}"); cloud.dirs.add(F); a.prefs.set(LEGACY, true);
    const old = gated(cloud.provider(), KEY, F);
    await createEncryptedFolder(cloud.provider(), KEY, "/New", PASS, PASS);
    // addProvider() not reached yet (persist() failed) or a sync still runs on the old gate
    await expect(old.upload(`${F}/secret`, "MARKER")).rejects.toThrow("decide");
  });
});

describe("K-02 header withheld from a device without a record", () => {
  it("EXPECTED: a folder full of encrypted names is not offered as plain", async () => {
    const { gate } = await make();
    await gate.upload(`${F}/manifest.json`, "{}"); await gate.mkdir(`${F}/changelog`);
    cloud.files.delete(`${F}/encryption.json`);
    b.use(); const p = cloud.provider(); const form = encryptionForm(document);
    let refused = false;
    try { await form.prepare(p, KEY, F); await gated(p, KEY, F).upload(`${F}/manifest.json`, "MARKER plaintext"); } catch { refused = true; }
    console.log("plaintext on server:", cloud.paths().filter(x => str(cloud.get(x)).includes("MARKER")));
    expect(refused).toBe(true);
  });
});

describe("K-03 rollback", () => {
  it("EXPECTED: the offer to accept disappears once the current list is served again", async () => {
    const { gate } = await make(); await gate.upload(`${F}/manifest.json`, "old");
    const path = cloud.paths().find(x => !x.endsWith("encryption.json"))!; const old = cloud.get(path);
    await gate.upload(`${F}/manifest.json`, "new"); const cur = cloud.get(path);
    cloud.put(path, old); await expect(gate.download(`${F}/manifest.json`)).rejects.toThrow("rollback");
    cloud.put(path, cur); expect(str(await gate.download(`${F}/manifest.json`))).toBe("new");
    expect(gate.rollbackSeen).toBe("");
  });
  it("EXPECTED: the second read is not immediate", async () => {
    const { gate } = await make(); await gate.upload(`${F}/manifest.json`, "old");
    const path = cloud.paths().find(x => !x.endsWith("encryption.json"))!; const old = cloud.get(path);
    await gate.upload(`${F}/manifest.json`, "new"); const cur = cloud.get(path);
    cloud.put(path, old); const c = cloud; setTimeout(() => c.put(path, cur), 100);
    expect(str(await gate.download(`${F}/manifest.json`))).toBe("new");
  });
  it("EXPECTED: accepting covers only what was shown", async () => {
    const { gate } = await make(); const v: Uint8Array[] = []; let path = "";
    for (const t of ["1", "2", "3"]) { await gate.upload(`${F}/manifest.json`, t); path = cloud.paths().find(x => !x.endsWith("encryption.json"))!; v.push(cloud.get(path)); }
    cloud.put(path, v[1]); await expect(gate.download(`${F}/manifest.json`)).rejects.toThrow("rollback");
    await gate.acceptCurrentVersions(); cloud.put(path, v[0]);
    await expect(gate.download(`${F}/manifest.json`)).rejects.toThrow("rollback");
  });
});

it("K-05 EXPECTED: a folder typed with a space at the end works", async () => {
  const p = cloud.provider(); await createEncryptedFolder(p, KEY, "/ZotCloud ", PASS, PASS);
  const g = gated(p, KEY, "/ZotCloud "); await g.upload("/ZotCloud /x", "y");
});

it("K-06 service that sends versions but ignores create-only: two devices, two headers", async () => {
  const mk = () => { const p = cloud.provider(); const w = p.writeVersioned; p.writeVersioned = async (path: string, d: any, e: any) => {
    if (e !== null) return w(path, d, e); await p.upload(path, d); return "v"; }; return p; };
  const pa = mk(), pb = mk();
  a.use(); await createEncryptedFolder(pa, KEY, F, PASS, PASS);
  const headA = (folderRecord(KEY) as any).header; const ga = gated(pa, KEY, F); await ga.upload(`${F}/a`, "1");
  // B listed the folder before A's header arrived; its write lands now
  b.use(); const list = pb.list; let first = true; pb.list = async (x: string) => first ? (first = false, []) : list(x);
  let err = ""; try { await createEncryptedFolder(pb, KEY, F, PASS, PASS); } catch (e: any) { err = e.message; }
  a.use(); let later = "ok"; try { await ga.upload(`${F}/b`, "2"); } catch (e: any) { later = e.message; }
  expect([str(cloud.get(`${F}/encryption.json`)) === headA, err, later]).toEqual([true, "", "ok"]);
  console.log("K-06", { sameHeader: str(cloud.files.get(`${F}/encryption.json`)?.data ?? utf8("none")) === headA, err, later });
});
