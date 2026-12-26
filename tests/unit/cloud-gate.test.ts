import { beforeEach, describe, expect, it, vi } from "vitest";
import { CancelToken, transferMonitor } from "../../src/modules/core/transfer-monitor";
import {
  continueUnencrypted, createEncryptedFolder, enterPassphrase, folderRecord, inspectFolder, joinEncryptedFolder,
  passphraseName, SeenVersions, usePlainFolder,
} from "../../src/modules/crypto/folder";
import { CHUNK, createHeader } from "../../src/modules/crypto/format";
import { CloudGate, gated } from "../../src/modules/providers/cloud-gate";
import { MemoryCloud, Profile, disk, io, str, useDisk, utf8 } from "./crypto-cloud";
import { referenceKeys, referenceName, referenceOpen, referenceSeal } from "./reference-crypto";

const PASS = "patru cuvinte fara legatura";
const F = "/ZotCloud";
const KEY = "webdav";
const HEADER = `${F}/encryption.json`;
const CLAIM = /^\/ZotCloud\/encryption-claim-[0-9a-f-]+\.json$/;
const LEGACY = "extensions.zotcloud.encryptData";

vi.setConfig({ testTimeout: 30000 }); // an older answer is read again after a while

let cloud: MemoryCloud, a: Profile, b: Profile, notices: Map<string, string>;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  cloud = new MemoryCloud();
  b = new Profile();
  a = new Profile();
  useDisk();
  notices = new Map();
  vi.spyOn(transferMonitor, "notice").mockImplementation((key: string, text: string) => { notices.set(key, text); });
  vi.spyOn(transferMonitor, "clearNotice").mockImplementation((key: string) => { notices.delete(key); });
});

async function encrypted(profile = a, options = {}): Promise<{ gate: CloudGate; provider: any }> {
  profile.use();
  const provider = cloud.provider(options);
  if (cloud.files.has(HEADER)) await joinEncryptedFolder(provider, KEY, F, PASS);
  else await createEncryptedFolder(provider, KEY, F, PASS, PASS, { settleMs: 0 });
  return { gate: gated(provider, KEY, F), provider };
}
const restart = (profile: Profile, provider = cloud.provider()) => { profile.use(); return gated(provider, KEY, F); };
const reference = () => referenceKeys(str(cloud.get(HEADER)), PASS);
const manifestPath = () => `${F}/${referenceName(reference(), "", "manifest.json")}`;
const fails = (p: Promise<unknown>, message: string) => expect(p).rejects.toThrow(message);
const all = (gate: CloudGate): Array<[string, () => Promise<unknown>]> => [...reads(gate), ...writes(gate)];
const reads = (g: CloudGate): Array<[string, () => Promise<unknown>]> => [
  ["download", () => g.download(`${F}/x`)], ["readVersioned", () => g.readVersioned(`${F}/x`)],
  ["list", () => g.list(F)], ["getFileInfo", () => g.getFileInfo(`${F}/x`)], ["exists", () => g.exists(`${F}/x`)],
  ["downloadFile", () => g.downloadFile!(`${F}/x`, "/local")], ["serverTime", () => g.serverTime(`${F}/x`)],
];
const writes = (g: CloudGate): Array<[string, () => Promise<unknown>]> => [
  ["upload", () => g.upload(`${F}/x`, "MARKER")], ["writeVersioned", () => g.writeVersioned(`${F}/x`, "MARKER", null)],
  ["mkdir", () => g.mkdir(`${F}/x`)], ["delete", () => g.delete(`${F}/x`)],
  ["copy", () => g.copy(`${F}/x`, `${F}/y`)], ["move", () => g.move(`${F}/x`, `${F}/y`)],
  ["uploadFile", () => g.uploadFile!(`${F}/x`, "/local")],
];

describe("making an encrypted folder", () => {
  it("needs a folder without data, and changes nothing in one that has any", async () => {
    cloud.dirs.add(F);
    cloud.put(`${F}/manifest.json`, "MARKER");
    const p = cloud.provider();
    expect(await inspectFolder(p, F)).toBe("data");
    await fails(createEncryptedFolder(p, KEY, F, PASS, PASS), "zotcloud-enc-folder-not-empty");
    expect(cloud.writes()).toEqual([]);
    expect(folderRecord(KEY)).toBeNull();
    expect(a.logins.all()).toEqual([]);
  });
  it("does not take a failed listing for an empty folder", async () => {
    cloud.before = (op) => { if (op === "LIST") throw new Error("503"); };
    await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS), "503");
    expect(cloud.writes()).toEqual([]);
  });
  it("refuses a weak or mistyped passphrase before any request", async () => {
    await fails(createEncryptedFolder(cloud.provider(), KEY, F, "short", "short"), "zotcloud-enc-passphrase-short");
    await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, `${PASS}x`), "zotcloud-enc-passphrase-differs");
    expect(cloud.requests).toEqual([]);
  });
  it.each([true, false])("two devices at once with one passphrase use one header (atomic: %s)", async (atomic) => {
    const both = [a, b].map((profile) => {
      profile.use();
      return createEncryptedFolder(cloud.provider({ atomic }), profile === a ? "webdav" : "dropbox", F, PASS, PASS, { settleMs: 30 });
    });
    await Promise.all(both);
    // Both ran on the last profile, under their own connection.
    const [one, two] = ["webdav", "dropbox"].map(k => folderRecord(k) as any);
    expect(one.header).toBe(str(cloud.get(HEADER)));
    expect(two.header).toBe(one.header);
    await gated(cloud.provider(), "webdav", F).upload(`${F}/a`, "one");
    expect(str(await gated(cloud.provider(), "dropbox", F).download(`${F}/a`))).toBe("one");
  });
  it.each([true, false])("two at once with different passphrases, on a server that ignores create-only: one header, never replaced (versions: %s)", async (atomic) => {
    const careless = () => {
      const p = cloud.provider({ atomic });
      p.writeVersioned = async (path: string, data: any) => { await p.upload(path, data); return "v"; };
      return p;
    };
    const results = await Promise.allSettled([["webdav", PASS], ["dropbox", "cu totul alta fraza de acces"]].map(([key, pass]) =>
      createEncryptedFolder(careless(), key, F, pass, pass, { settleMs: 30 })));
    expect(results.filter(r => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect(cloud.writes().filter(w => w === `PUT ${HEADER}`).length).toBeLessThanOrEqual(1);
    expect(cloud.writes()).not.toContain(`DELETE ${HEADER}`);
    for (const key of ["webdav", "dropbox"]) {
      const record = folderRecord(key) as any;
      if (record) expect(record.header).toBe(str(cloud.get(HEADER)));
    }
  });
  describe("K-09: a creation that was interrupted", () => {
    const CLAIMS = "extensions.zotcloud.encryptionClaims";
    const once = (hit: (op: string, path: string) => boolean) => {
      let done = false;
      cloud.before = (op, path) => { if (!done && hit(op, path)) { done = true; throw new Error("503"); } };
    };
    const claimed = (op: string, path = "") => CLAIM.test(path) && op === "PUT";
    const faults: Array<[string, (op: string, path: string) => boolean]> = [
      ["listing after the claim", (op) => op === "LIST" && cloud.files.size > 0],
      ["look for a header after the claim", (op, path) => op === "GET" && path === HEADER && cloud.files.size > 0],
      ["header", (op, path) => op === "PUT" && path === HEADER],
      ["removal of the claim", (op) => op === "DELETE"],
    ];
    const interrupted = async (profile = a, hit = faults[2][1]) => {
      profile.use();
      once(hit);
      await fails(createEncryptedFolder(cloud.provider({ atomic: false }), KEY, F, PASS, PASS, { settleMs: 1 }), "503");
      cloud.before = () => {};
      return cloud.paths().filter(p => CLAIM.test(p));
    };

    it.each(faults)("503 at: %s. The same user simply tries again, also after a restart", async (_name, hit) => {
      expect(await interrupted(a, hit)).toHaveLength(1);
      const provider = cloud.provider({ atomic: false });
      if (await inspectFolder(provider, F) === "encrypted") {
        await joinEncryptedFolder(provider, KEY, F, PASS);
      } else {
        await createEncryptedFolder(provider, KEY, F, PASS, PASS, { settleMs: 1 });
        expect(cloud.paths()).toEqual([HEADER]);
        expect(a.prefs.has(CLAIMS)).toBe(false);
      }
      await gated(provider, KEY, F).upload(`${F}/x`, "ok");
    });
    it("the claim is on disk before the server has it, so a crash at any point leaves it known", async () => {
      let flushed = "";
      (globalThis as any).Services.prefs = { savePrefFile: () => { flushed = a.prefs.get(CLAIMS); } };
      let seen = false;
      cloud.before = (op, path) => { if (claimed(op, path)) { seen = true; expect(flushed).toContain(path.split("/").pop()); } };
      await createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS);
      expect(seen).toBe(true);
      delete (globalThis as any).Services.prefs;
    });
    it("sends the same header again, so a first one that arrives late changes nothing", async () => {
      let first = "";
      cloud.before = (op, path, data) => { if (op === "PUT" && path === HEADER) { first = str(data!); throw new Error("timeout"); } };
      await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS), "timeout");
      cloud.before = () => {};
      await createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS);
      expect(first).toContain("folderId");
      expect(str(cloud.get(HEADER))).toBe(first);
    });
    it("with another passphrase, that one counts", async () => {
      await interrupted();
      const other = "cu totul alta fraza de acces";
      await createEncryptedFolder(cloud.provider(), KEY, F, other, other);
      await fails(joinEncryptedFolder(cloud.provider(), KEY, F, PASS), "passphrase-wrong");
      await joinEncryptedFolder(cloud.provider(), KEY, F, other);
    });
    it("the user may also go on without encryption: the claim is taken back", async () => {
      await interrupted();
      await usePlainFolder(cloud.provider(), KEY, F);
      expect(cloud.paths()).toEqual([]);
      expect(a.prefs.has(CLAIMS)).toBe(false);
    });
    it("the claim of another device is never removed; the message names the file", async () => {
      const [path] = await interrupted(b);
      a.use();
      const texts = vi.spyOn(await import("../../src/modules/crypto/messages"), "say");
      await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS, { settleMs: 1 }), "zotcloud-enc-being-created");
      await fails(usePlainFolder(cloud.provider(), KEY, F), "zotcloud-enc-being-created");
      expect(texts.mock.calls.filter(([id]) => id === "zotcloud-enc-being-created"))
        .toEqual([1, 2].map(() => ["zotcloud-enc-being-created", { file: path.split("/").pop() }]));
      expect(cloud.paths()).toEqual([path]);
      expect(cloud.writes()).not.toContain(`DELETE ${path}`);
    });
    it.each(["manifest.json", `encryption-claim-${"0".repeat(8)}.json`])("our own claim stays if the folder holds anything else (%s)", async (name) => {
      const [path] = await interrupted();
      cloud.put(`${F}/${name}`, "x");
      const refused = name === "manifest.json" ? "zotcloud-enc-folder-not-empty" : "zotcloud-enc-being-created";
      await fails(usePlainFolder(cloud.provider(), KEY, F), "zotcloud-enc-being-created");
      await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS, { settleMs: 1 }), refused);
      expect(cloud.writes()).not.toContain(`DELETE ${path}`);
    });
    it("a creation still running in this Zotero is not taken for a leftover", async () => {
      const provider = cloud.provider({ atomic: false });
      const first = createEncryptedFolder(provider, KEY, F, PASS, PASS, { settleMs: 300 });
      await vi.waitFor(() => expect(cloud.paths().some(p => CLAIM.test(p))).toBe(true), 5000);
      await fails(usePlainFolder(provider, "dropbox", F), "zotcloud-enc-being-created");
      await first;
      expect(cloud.paths()).toEqual([HEADER]);
    });
  });
  it("without create-only writes, the header that arrives last is the one used", async () => {
    const other = (await createHeader(PASS)).text;
    let sent = false;
    cloud.before = (op, path) => {
      if (op !== "PUT" || sent || path !== HEADER) return;
      sent = true;
      setTimeout(() => cloud.put(HEADER, other), 20); // the other device's request is still under way
    };
    await createEncryptedFolder(cloud.provider({ atomic: false }), KEY, F, PASS, PASS, { settleMs: 100 });
    expect((folderRecord(KEY) as any).header).toBe(other);
  });
  it("the second device with another passphrase is told so and never replaces the header", async () => {
    const other = (await createHeader("cu totul alta fraza de acces")).text;
    cloud.before = (op, path) => { if (op === "PUT" && path === HEADER) cloud.put(HEADER, other); };
    await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS), "zotcloud-enc-created-elsewhere");
    expect(str(cloud.get(HEADER))).toBe(other);
    expect(folderRecord(KEY)).toBeNull();
  });
  it("refuses if unencrypted data arrives meanwhile, and deletes nothing", async () => {
    cloud.before = (op, path) => { if (op === "PUT" && path === HEADER) cloud.put(`${F}/manifest.json`, "MARKER"); };
    await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS), "zotcloud-enc-plain-arrived");
    expect(cloud.paths()).toEqual([HEADER, `${F}/manifest.json`]);
    expect(cloud.writes().filter(w => /DELETE/.test(w) && !w.includes("encryption-claim-"))).toEqual([]);
    expect(folderRecord(KEY)).toBeNull();
  });
  it("joins only with the right passphrase", async () => {
    await encrypted(a);
    b.use();
    await fails(joinEncryptedFolder(cloud.provider(), KEY, F, "alta fraza complet gresita"), "zotcloud-enc-passphrase-wrong");
    await fails(joinEncryptedFolder(cloud.provider(), KEY, F, ""), "zotcloud-enc-needs-passphrase");
    expect(folderRecord(KEY)).toBeNull();
  });
});

describe("two devices share a folder", () => {
  it("and the server never sees a title, name, hash, device or passphrase", async () => {
    const markers = ["MARKER", "Popescu", "device-of-ana", "1766750000123", "attachments", "changelog", "snapshots", "manifest",
      "abcdef0123456789", ".pdf", ".json", PASS, "cuvinte"];
    const { gate: one } = await encrypted(a);
    await one.mkdir(`${F}/changelog/device-of-ana`);
    await one.upload(`${F}/changelog/device-of-ana/1766750000123-x.json`, JSON.stringify([{ title: "MARKER Popescu" }]));
    await one.writeVersioned(`${F}/attachments/_manifest.json`, JSON.stringify({ files: { abcdef0123456789: "MARKER" } }), null);
    await one.upload(`${F}/manifest.json`, "MARKER first");
    await one.upload(`${F}/attachments/abcdef0123456789.pdf`, utf8("%PDF MARKER").buffer as ArrayBuffer);
    disk.set("/local", utf8("MARKER from disk"));
    await one.uploadFile!(`${F}/attachments/Popescu.pdf`, "/local");

    const { gate: two } = await encrypted(b);
    expect((await two.list(F)).map(f => f.name).sort()).toEqual(["attachments", "changelog", "manifest.json"]);
    const [device] = await two.list(`${F}/changelog`);
    expect(device).toMatchObject({ name: "device-of-ana", path: `${F}/changelog/device-of-ana`, isDirectory: true });
    const [batch] = await two.list(device.path);
    expect(JSON.parse(str(await two.download(batch.path)))[0].title).toBe("MARKER Popescu");
    const { data, version } = await two.readVersioned(`${F}/attachments/_manifest.json`);
    await two.writeVersioned(`${F}/attachments/_manifest.json`, `${str(data)} `, version);
    await two.upload(`${F}/manifest.json`, "MARKER second");
    await two.copy(`${F}/attachments/Popescu.pdf`, `${F}/attachments/abc.pdf`);
    await two.move(`${F}/attachments/abc.pdf`, `${F}/attachments/abd.pdf`);
    expect(str(await two.download(`${F}/attachments/abd.pdf`))).toBe("MARKER from disk");
    expect(await two.exists(`${F}/attachments/abc.pdf`)).toBe(false);

    a.use();
    expect(str(await one.download(`${F}/manifest.json`))).toBe("MARKER second");
    await two.delete(`${F}/attachments/abd.pdf`);
    expect((await one.list(`${F}/attachments`)).map(f => f.name).sort())
      .toEqual(["Popescu.pdf", "_manifest.json", "abcdef0123456789.pdf"]);

    // The header and the folder chosen by the user are the only readable names.
    const names = cloud.received.map(r => Buffer.from(r).toString("latin1")).filter(n => n !== HEADER && !CLAIM.test(n));
    expect(names.length).toBeGreaterThan(30);
    for (const name of names) for (const marker of markers) expect(name).not.toContain(marker);
    for (const { path } of cloud.requests) expect(path).toMatch(/^\/ZotCloud(\/encryption(-claim-[0-9a-f-]+)?\.json|(\/[\w-]{128})*)$/);
    for (const path of cloud.paths().filter(p => p !== HEADER)) expect(str(cloud.get(path).slice(0, 6))).toBe("ZCLENC");
    expect(notices.size).toBe(0);
  });
  it("what is stored follows the format, checked with node:crypto", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/attachments/a.pdf`, "MARKER");
    const keys = reference();
    const stored = `${F}/${referenceName(keys, "", "attachments")}/${referenceName(keys, "attachments", "a.pdf")}`;
    expect(str(referenceOpen(keys, "attachments/a.pdf", cloud.get(stored)).content)).toBe("MARKER");
  });
  it("a versioned write loses against another device's", async () => {
    const { gate: one } = await encrypted(a);
    await one.writeVersioned(`${F}/manifest.json`, "1", null);
    await expect(one.writeVersioned(`${F}/manifest.json`, "x", null)).rejects.toMatchObject({ name: "ConflictError", message: expect.stringContaining(`${F}/manifest.json`) });
    const { version } = await one.readVersioned(`${F}/manifest.json`);
    const { gate: two } = await encrypted(b);
    await two.upload(`${F}/manifest.json`, "2");
    a.use();
    await expect(one.writeVersioned(`${F}/manifest.json`, "3", version)).rejects.toMatchObject({ name: "ConflictError" });
    expect(str(await one.download(`${F}/manifest.json`))).toBe("2");
  });
});

describe("a server that lies", () => {
  it("exchanged, renamed, moved and altered objects are refused", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/attachments/a`, "content A");
    await gate.upload(`${F}/attachments/b`, "content B");
    await gate.upload(`${F}/snapshots/a`, "content C");
    const k = reference();
    const at = (dir: string, name: string) => `${F}/${referenceName(k, "", dir)}/${referenceName(k, dir, name)}`;
    const [pa, pb, ps] = [at("attachments", "a"), at("attachments", "b"), at("snapshots", "a")];
    const originals = [pa, pb, ps].map(p => cloud.get(p));
    cloud.put(pa, originals[1]);
    await fails(gate.download(`${F}/attachments/a`), "zotcloud-enc-damaged");
    cloud.put(pa, originals[2]); // same name, other directory
    await fails(gate.download(`${F}/attachments/a`), "zotcloud-enc-damaged");
    cloud.put(pa, "MARKER plain");
    await fails(gate.download(`${F}/attachments/a`), "zotcloud-enc-damaged");
    // The name of one directory entry put into another directory
    cloud.put(`${F}/${referenceName(k, "", "snapshots")}/${referenceName(k, "attachments", "b")}`, originals[1]);
    expect((await gate.list(`${F}/snapshots`)).map(f => f.name)).toEqual(["a"]);
  });
  it("an object of another encrypted folder with the same passphrase is refused", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/a`, "x");
    const otherKeys = referenceKeys((await createHeader(PASS)).text, PASS);
    cloud.put(`${F}/${referenceName(reference(), "", "a")}`, referenceSeal(otherKeys, "a", 0, utf8("y")));
    await fails(gate.download(`${F}/a`), "zotcloud-enc-damaged");
  });
  it("an older list is refused, also after a restart, until the user accepts it", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/manifest.json`, "old");
    const old = cloud.get(manifestPath());
    await gate.upload(`${F}/manifest.json`, "new");
    cloud.put(manifestPath(), old);
    await fails(gate.download(`${F}/manifest.json`), "zotcloud-enc-rollback");
    const later = restart(a);
    await fails(later.readVersioned(`${F}/manifest.json`), "zotcloud-enc-rollback");
    expect(later.rollbackSeen).toBe("manifest.json");
    await fails(later.upload(`${F}/manifest.json`, "newer"), "zotcloud-enc-rollback");
    await fails(later.downloadFile!(`${F}/manifest.json`, "/local"), "zotcloud-enc-rollback");
    await later.acceptCurrentVersions();
    expect(str(await later.download(`${F}/manifest.json`))).toBe("old");
    expect(later.rollbackSeen).toBe("");
  });
  it.each([true, false])("an older list is refused when read into a file too (service streams: %s)", async (streams) => {
    const { gate } = await encrypted(a, { streams });
    await gate.upload(`${F}/manifest.json`, "old");
    const old = cloud.get(manifestPath());
    await gate.upload(`${F}/manifest.json`, "new");
    cloud.put(manifestPath(), old);
    await fails(gate.downloadFile!(`${F}/manifest.json`, "/copy"), "zotcloud-enc-rollback");
    expect(disk.has("/copy")).toBe(false);
  });
  it("what was seen is never lowered by a slower request", () => {
    const seen = new SeenVersions(new Uint8Array(16), KEY);
    seen.raise("manifest.json", 9);
    seen.raise("manifest.json", 5);
    expect(new SeenVersions(new Uint8Array(16), KEY).get("manifest.json")).toBe(9);
  });
  it("the same folder copied to a second service is not an older version of the first", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/manifest.json`, "1");
    const copy = new MemoryCloud();
    copy.dirs.add(F);
    for (const [path, { data }] of cloud.files) copy.put(path, data);
    await gate.upload(`${F}/manifest.json`, "2");
    await joinEncryptedFolder(copy.provider(), "dropbox", F, PASS);
    expect(str(await gated(copy.provider(), "dropbox", F).download(`${F}/manifest.json`))).toBe("1");
    expect(str(await gate.download(`${F}/manifest.json`))).toBe("2");
  });
  it("accepting covers the files that were shown, and only as they were shown", async () => {
    const { gate } = await encrypted();
    const names = ["manifest.json", "attachments/_manifest.json"];
    const at = (n: string) => `${F}/${n.split("/").map((part, i, all) => referenceName(reference(), all.slice(0, i).join("/"), part)).join("/")}`;
    const old: Record<string, Uint8Array> = {};
    for (const n of names) { await gate.upload(`${F}/${n}`, "1"); old[n] = cloud.get(at(n)); await gate.upload(`${F}/${n}`, "2"); }
    cloud.put(at(names[0]), old[names[0]]);
    await fails(gate.download(`${F}/${names[0]}`), "zotcloud-enc-rollback");
    const shown = gate.olderVersions;
    expect(shown.map(v => v.path)).toEqual([names[0]]);
    cloud.put(at(names[1]), old[names[1]]);
    await fails(gate.download(`${F}/${names[1]}`), "zotcloud-enc-rollback");
    await gate.acceptCurrentVersions(shown);
    expect(str(await gate.download(`${F}/${names[0]}`))).toBe("1");
    await fails(gate.download(`${F}/${names[1]}`), "zotcloud-enc-rollback");
    expect(gate.rollbackSeen).toBe(names[1]);
    await gate.upload(`${F}/${names[0]}`, "3");
    await gate.acceptCurrentVersions(shown); // clicked late: nothing of it is shown any more
    cloud.put(at(names[0]), old[names[0]]);
    await fails(gate.download(`${F}/${names[0]}`), "zotcloud-enc-rollback");
  });
  it("a damaged object is reported with its name on the server", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/a`, "x");
    const stored = `${F}/${referenceName(reference(), "", "a")}`;
    cloud.put(stored, "garbage");
    const error = vi.spyOn(await import("../../src/modules/crypto/messages"), "say");
    await fails(gate.download(`${F}/a`), "zotcloud-enc-damaged-stored");
    expect(error.mock.calls.pop()).toEqual(["zotcloud-enc-damaged-stored", { path: "a", stored }]);
    expect(cloud.files.has(stored)).toBe(true);
  });
  it("an unnumbered object in place of a list counts as older", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/manifest.json`, "new");
    cloud.put(manifestPath(), referenceSeal(reference(), "manifest.json", 0, utf8("x")));
    await fails(gate.download(`${F}/manifest.json`), "zotcloud-enc-rollback");
  });
  it("one stale answer is not an alarm", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/manifest.json`, "old");
    const old = cloud.get(manifestPath());
    await gate.upload(`${F}/manifest.json`, "new");
    const current = cloud.get(manifestPath());
    cloud.put(manifestPath(), old);
    let reads = 0;
    cloud.before = (op, path) => { if (op === "GET" && path === manifestPath() && ++reads === 2) cloud.put(path, current); };
    expect(str(await gate.download(`${F}/manifest.json`))).toBe("new");
  });
  it("a list made again on a device without memory is not an alarm for the others", async () => {
    const { gate: one } = await encrypted(a);
    for (let i = 0; i < 5; i++) await one.upload(`${F}/manifest.json`, `v${i}`);
    await one.delete(`${F}/manifest.json`);
    await new Promise(resolve => setTimeout(resolve, 10));
    const { gate: two } = await encrypted(b);
    await two.upload(`${F}/manifest.json`, "again");
    a.use();
    expect(str(await one.download(`${F}/manifest.json`))).toBe("again");
  });
  it("a slow clock does not make a device's own write look old", async () => {
    const { gate: one } = await encrypted(a);
    await one.upload(`${F}/manifest.json`, "1");
    const { gate: two } = await encrypted(b);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now - 3600e3);
    await two.upload(`${F}/manifest.json`, "2");
    a.use();
    expect(str(await one.download(`${F}/manifest.json`))).toBe("2");
  });
});

describe("the header", () => {
  const later = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60000);

  it("missing: nothing is read or written, and it is not made again", async () => {
    await encrypted();
    cloud.files.delete(HEADER);
    cloud.requests = [];
    for (const [, call] of all(restart(a))) await fails(call(), "zotcloud-enc-header-missing");
    expect(cloud.writes()).toEqual([]);
  });
  it("replaced by another valid one: refused", async () => {
    await encrypted();
    cloud.put(HEADER, (await createHeader(PASS)).text);
    for (const [, call] of all(restart(a))) await fails(call(), "zotcloud-enc-header-changed");
    expect(cloud.writes().filter(w => !/\/encryption(-claim-[0-9a-f-]+)?\.json$/.test(w) && w !== `MKDIR ${F}`)).toEqual([]);
  });
  it("is looked at again while running", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/a`, "x");
    cloud.files.delete(HEADER);
    later();
    await fails(gate.upload(`${F}/b`, "x"), "zotcloud-enc-header-missing");
  });
  it("is not reported as something foreign", async () => {
    const { gate } = await encrypted();
    await gate.list(F);
    expect(transferMonitor.notice).not.toHaveBeenCalled();
  });
  it("cannot be reached or removed through the gate", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/a`, "x");
    expect((await gate.list(F)).map(f => f.name)).toEqual(["a"]);
    await fails(gate.delete(F), "zotcloud-enc-reserved");
    await gate.delete(HEADER); // means a file of that name inside, which has another name there
    expect(cloud.files.has(HEADER)).toBe(true);
  });
  it("nothing outside the folder is touched", async () => {
    const { gate } = await encrypted();
    await fails(gate.upload("/Other/x", "MARKER"), "zotcloud-enc-outside");
    await fails(gate.upload("/ZotCloudX/x", "MARKER"), "zotcloud-enc-outside");
    await fails(gate.upload(`${F}/../x`, "MARKER"), "not allowed");
  });
});

describe("the passphrase", () => {
  it("is only in the password manager", async () => {
    await encrypted();
    expect(a.logins.all().map((l: any) => [l.httpRealm, l.password])).toEqual([[passphraseName(KEY), PASS]]);
    expect(JSON.stringify([...a.prefs])).not.toContain("cuvinte");
  });
  it.each<[string, () => void, string]>([
    ["missing", () => a.logins.all().length = 0, "zotcloud-enc-passphrase-missing"],
    ["wrong", () => { a.logins.all()[0].password = "alta fraza complet gresita"; }, "zotcloud-enc-passphrase-wrong"],
    ["locked", () => { a.logins.isLoggedIn = false; }, "locked"],
  ])("%s: nothing goes out, nothing changes, no dialog", async (_, spoil, message) => {
    await encrypted();
    const before = cloud.paths();
    disk.set("/local", utf8("MARKER"));
    spoil();
    cloud.requests = [];
    for (const [, call] of all(restart(a))) await fails(call(), message);
    expect(cloud.requests).toEqual([]);
    expect(cloud.paths()).toEqual(before);
    expect([a.logins.prompts, a.logins.dialogs]).toEqual([0, 0]);
    // The kind of error that stops a run at once and is not retried
    await expect(restart(a).upload(`${F}/x`, "")).rejects.toBeInstanceOf((await import("../../src/modules/utils/transfer")).AuthRequiredError);
  });
  it("can be entered again, and works without a restart", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/a`, "x");
    a.logins.all().length = 0;
    const later = restart(a);
    await fails(later.download(`${F}/a`), "passphrase-missing");
    await fails(enterPassphrase(KEY, "alta fraza complet gresita"), "passphrase-wrong");
    expect(a.logins.all()).toEqual([]);
    expect(await enterPassphrase(KEY, PASS)).toBe(true);
    expect(str(await later.download(`${F}/a`))).toBe("x");
  });
  it("is forgotten on Disconnect, and the connection can then send nothing", async () => {
    const { gate, provider } = await encrypted();
    await gate.disconnect();
    expect(provider.connected).toBe(false);
    expect(a.logins.all()).toEqual([]);
    cloud.requests = [];
    for (const [, call] of all(restart(a, cloud.provider({ streams: true })))) await fails(call(), "zotcloud-enc-closed");
    expect(cloud.requests).toEqual([]);
  });
});

describe("unencrypted data in an encrypted folder", () => {
  it("from an old version is never used, and is reported once", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/manifest.json`, "genuine");
    await gate.mkdir(`${F}/changelog`);
    // What 0.1.11 writes when it is pointed at this folder
    for (const p of ["manifest.json", "changelog/old/1.json", "snapshots/1.json", "attachments/_manifest.json"]) {
      await cloud.provider().upload(`${F}/${p}`, "MARKER");
    }
    expect((await gate.list(F)).map(f => f.name).sort()).toEqual(["changelog", "manifest.json"]);
    expect(await gate.list(`${F}/changelog`)).toEqual([]);
    expect(str(await gate.download(`${F}/manifest.json`))).toBe("genuine");
    await expect(gate.download(`${F}/snapshots/1.json`)).rejects.toMatchObject({ name: "NotFoundError", message: `File not found: ${F}/snapshots/1.json` });
    expect([...notices.keys()]).toEqual([`encryption-foreign:${KEY}`]);
    expect(cloud.files.has(`${F}/changelog/old/1.json`)).toBe(true); // not ours to delete
  });
});

describe("a folder that is not encrypted", () => {
  it("passes through unchanged", async () => {
    const provider = cloud.provider({ streams: true });
    const gate = gated(provider, KEY, F);
    disk.set("/local", utf8("from disk"));
    await gate.upload(`${F}/a.json`, "text");
    await gate.uploadFile!(`${F}/b`, "/local");
    expect(str(cloud.get(`${F}/a.json`))).toBe("text");
    expect(str(cloud.get(`${F}/b`))).toBe("from disk");
    expect(await gate.getFileInfo(`${F}/a.json`)).toEqual(await provider.getFileInfo(`${F}/a.json`));
    expect(await gate.move(`${F}/a.json`, `${F}/c.json`)).toBe(true);
    expect(await gate.copy(`${F}/c.json`, `${F}/d.json`)).toBe(false); // not offered by this service
    expect([gate.getName(), gate.encrypted, gate.atomicVersions]).toEqual(["Memory", false, true]);
    expect(gated(cloud.provider(), KEY, F).uploadFile).toBeUndefined();
  });
  it("turns out to be encrypted: nothing is written or read", async () => {
    await encrypted(a);
    b.use();
    cloud.requests = [];
    await fails(usePlainFolder(cloud.provider(), KEY, F), "zotcloud-enc-folder-is-encrypted");
    for (const [, call] of all(gated(cloud.provider({ streams: true }), KEY, F))) await fails(call(), "zotcloud-enc-folder-is-encrypted");
    expect(cloud.writes()).toEqual([]);
  });
  it.each([128, 171, 214, 235])("holds names of the encrypted form (%i characters) but no header: refused, also while running", async (length) => {
    cloud.put(`${F}/${"aB-_".repeat(60).slice(0, length)}`, "x");
    cloud.dirs.add(F);
    await fails(inspectFolder(cloud.provider(), F), "zotcloud-enc-header-hidden");
    await fails(usePlainFolder(cloud.provider(), KEY, F), "zotcloud-enc-header-hidden");
    await fails(createEncryptedFolder(cloud.provider(), KEY, F, PASS, PASS), "zotcloud-enc-header-hidden");
    await fails(gated(cloud.provider(), KEY, F).upload(`${F}/a`, "MARKER"), "zotcloud-enc-header-hidden"); // connected by an earlier version
    expect(cloud.writes()).toEqual([]);
    expect(folderRecord(KEY)).toBeNull();
  });
  it("K-10: a foreign name of the same length, such as a SHA-512, does not matter", async () => {
    const hash = "0123456789abcdef".repeat(8);
    for (const name of [hash, hash.toUpperCase(), "a-title-in-lower-case_".repeat(10).slice(0, 171)]) cloud.put(`${F}/${name}`, "x");
    cloud.dirs.add(F);
    await usePlainFolder(cloud.provider(), KEY, F);
    await gated(cloud.provider(), KEY, F).upload(`${F}/a`, "x");
    expect(await inspectFolder(cloud.provider(), F)).toBe("data");
  });
  it("a listing that fails is not an empty folder", async () => {
    cloud.before = (op) => { if (op === "LIST") throw new Error("503"); };
    await fails(usePlainFolder(cloud.provider(), KEY, F), "503");
    await fails(gated(cloud.provider(), KEY, F).upload(`${F}/a`, "MARKER"), "503");
    expect(cloud.writes()).toEqual([]);
  });
  it("gets encrypted by another device while this one runs", async () => {
    const gate = gated(cloud.provider(), KEY, F);
    await gate.upload(`${F}/a`, "x");
    cloud.put(HEADER, (await createHeader(PASS)).text);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60000);
    await fails(gate.upload(`${F}/b`, "MARKER"), "zotcloud-enc-folder-is-encrypted");
    expect(cloud.files.has(`${F}/b`)).toBe(false);
  });
  it("an unknown answer about the header stops the write", async () => {
    cloud.before = (op, path) => { if (path === HEADER) throw new Error("503"); };
    await fails(gated(cloud.provider(), KEY, F).upload(`${F}/a`, "MARKER"), "503");
    expect(cloud.writes()).toEqual([]);
  });
  it("nobody writes a header by hand", async () => {
    await fails(gated(cloud.provider(), KEY, F).upload(HEADER, "{}"), "zotcloud-enc-reserved");
  });
  it("settings of another folder, or unreadable ones, are not applied to this one", async () => {
    await encrypted();
    for (const [, call] of all(gated(cloud.provider({ streams: true }), KEY, "/Other"))) await fails(call(), "zotcloud-enc-closed");
    a.prefs.set(`extensions.zotcloud.encryption.${KEY}`, "{broken");
    await fails(restart(a).upload(`${F}/x`, "MARKER"), "zotcloud-enc-closed");
  });
});

describe("a profile that believed the old option", () => {
  beforeEach(async () => {
    await cloud.provider().upload(`${F}/x`, "in the clear");
    disk.set("/local", utf8("MARKER"));
    cloud.requests = [];
    a.prefs.set(LEGACY, true);
  });

  it("downloads, but uploads and deletes nothing", async () => {
    const gate = gated(cloud.provider({ streams: true }), KEY, F);
    for (const [, call] of reads(gate)) await call();
    expect(str(await gate.download(`${F}/x`))).toBe("in the clear");
    for (const [, call] of writes(gate)) await fails(call(), "zotcloud-enc-decide");
    expect(cloud.writes()).toEqual([]);
    expect(a.prefs.get(LEGACY)).toBe(true);
  });
  it("first choice: goes on without encryption, for this folder of this connection only", async () => {
    const gate = gated(cloud.provider(), KEY, F);
    continueUnencrypted(KEY, F);
    await gate.upload(`${F}/y`, "ok");
    await fails(gated(cloud.provider(), "dropbox", F).upload(`${F}/z`, "MARKER"), "zotcloud-enc-decide");
  });
  it("a decision while the write waits for the server counts", async () => {
    const gate = gated(cloud.provider(), KEY, F);
    continueUnencrypted(KEY, F);
    cloud.before = async (op, path) => {
      if (op !== "GET" || path !== HEADER) return;
      cloud.before = () => {};
      await createEncryptedFolder(cloud.provider(), KEY, "/New", PASS, PASS);
    };
    await fails(gate.upload(`${F}/y`, "MARKER"), "zotcloud-enc-decide");
    await fails(gate.upload(`${F}/y`, "MARKER"), "zotcloud-enc-decide");
    expect(cloud.files.has(`${F}/y`)).toBe(false);
  });
  it("without the old option as well, a connection that was replaced writes nothing more to the former folder", async () => {
    a.prefs.delete(LEGACY);
    const gate = gated(cloud.provider(), KEY, F);
    await gate.upload(`${F}/y`, "ok");
    await createEncryptedFolder(cloud.provider(), KEY, "/New", PASS, PASS);
    await fails(gate.upload(`${F}/z`, "MARKER"), "zotcloud-enc-closed");
  });
  it("K-11: the first choice also works for the root of the storage", async () => {
    cloud.dirs.add("/"); cloud.dirs.add("");
    const gate = gated(cloud.provider(), KEY, "/");
    await fails(gate.upload("/y", "MARKER"), "zotcloud-enc-decide");
    continueUnencrypted(KEY, "/");
    expect(folderRecord(KEY)).toEqual({ state: "plain", folder: "" });
    await gate.upload("/y", "x");
    await gated(cloud.provider(), KEY, "/").upload("//z", "x");
    expect(cloud.writes()).toEqual(["PUT /y", "PUT /z"]);
  });
  it("second choice: a new encrypted folder; the old one stays as it is", async () => {
    const p = cloud.provider();
    await createEncryptedFolder(p, KEY, "/New", PASS, PASS);
    const gate = gated(p, KEY, "/New");
    await gate.upload("/New/x", "MARKER");
    expect(str(await gate.download("/New/x"))).toBe("MARKER");
    expect(str(cloud.get(`${F}/x`))).toBe("in the clear");
    expect(cloud.writes().filter(w => w.includes(F))).toEqual([]);
  });
});

describe("transfers", () => {
  const big = Uint8Array.from({ length: 3 * CHUNK + 77 }, (_, i) => i % 253);

  it.each([true, false])("a large file goes through in chunks (service streams: %s)", async (streams) => {
    const { gate } = await encrypted(a, { streams });
    disk.set("/local", big);
    io.largest = 0;
    await gate.uploadFile!(`${F}/attachments/big`, "/local");
    if (streams) expect(io.largest).toBeLessThanOrEqual(CHUNK + 16);
    expect([...disk.keys()]).toEqual(["/local"]); // no temporary file left
    expect((await gate.getFileInfo(`${F}/attachments/big`)).size).toBe(big.length);
    await gate.downloadFile!(`${F}/attachments/big`, "/copy");
    expect(Buffer.from(disk.get("/copy")!).equals(Buffer.from(big))).toBe(true);
    expect([...disk.keys()].sort()).toEqual(["/copy", "/local"]);
  });
  it.each([true, false])("asks right before the request, with everything encrypted, whether it may start (service streams: %s)", async (streams) => {
    const { gate } = await encrypted(a, { streams });
    disk.set("/local", big);
    await gate.uploadFile!(`${F}/there`, "/local");
    const sealing = vi.spyOn(crypto.subtle, "encrypt");
    const transfers: Array<[string, (options: any) => Promise<unknown>]> = [
      ["PUT", o => gate.upload(`${F}/x`, big.slice().buffer, o)], ["PUT", o => gate.uploadFile!(`${F}/y`, "/local", o)],
      ["GET", o => gate.download(`${F}/there`, o)], ["GET", o => gate.downloadFile!(`${F}/there`, "/copy", o)],
    ];
    for (const [op, transfer] of transfers) {
      sealing.mockClear();
      let sealedBefore = -1;
      cloud.requests = [];
      await expect(transfer({ ready: async () => { sealedBefore = sealing.mock.calls.length; throw new Error("not now"); } })).rejects.toThrow("not now");
      expect(cloud.requests.filter(r => r.op === op)).toEqual([]);
      expect(sealing.mock.calls.length).toBe(sealedBefore);
      if (op === "PUT") expect(sealedBefore).toBeGreaterThanOrEqual(4);
    }
    expect([...disk.keys()].filter(p => p.endsWith(".enc"))).toEqual([]);
  });
  it("a damaged large file leaves nothing behind", async () => {
    const { gate } = await encrypted(a, { streams: true });
    disk.set("/local", big);
    await gate.uploadFile!(`${F}/big`, "/local");
    const path = `${F}/${referenceName(reference(), "", "big")}`;
    cloud.put(path, cloud.get(path).slice(0, 52 + 2 * (CHUNK + 16))); // cut at a chunk, after a good one
    await fails(gate.downloadFile!(`${F}/big`, "/copy"), "zotcloud-enc-damaged");
    expect([...disk.keys()]).toEqual(["/local"]);
    // Good chunks are written before the damaged one is met.
    await gate.uploadFile!(`${F}/big`, "/local");
    const stored = cloud.get(path).slice();
    stored[stored.length - 1] ^= 1;
    cloud.put(path, stored);
    await fails(gate.downloadFile!(`${F}/big`, "/copy"), "zotcloud-enc-damaged");
    expect([...disk.keys()]).toEqual(["/local"]);
  });
  it("progress counts the content, and sizes are those of the content", async () => {
    const { gate } = await encrypted();
    const seen: number[][] = [];
    const info = await gate.upload(`${F}/a`, "x".repeat(1000), { onProgress: (...n) => seen.push(n) });
    expect(info).toMatchObject({ name: "a", path: `${F}/a`, size: 1000 });
    expect(seen).toEqual([[500, 1000], [1000, 1000]]);
    expect((await gate.list(F))[0]).toEqual({ name: "a", path: `${F}/a`, size: 1000, lastModified: "2026-01-01T00:00:00Z", isDirectory: false, etag: expect.any(String) });
    expect(await gate.getFileInfo(`${F}/a`)).not.toHaveProperty("sha256");
  });
  it("cancel stops the upload", async () => {
    const { gate } = await encrypted();
    const token = new CancelToken();
    token.cancel();
    await expect(gate.upload(`${F}/a`, "x", { token })).rejects.toMatchObject({ name: "TransferCancelledError" });
    expect((await gate.list(F))).toEqual([]);
  });
  it("copy does not replace a file; a missing source is no copy", async () => {
    const { gate } = await encrypted();
    await gate.upload(`${F}/a`, "A");
    await gate.upload(`${F}/b`, "B");
    await expect(gate.copy(`${F}/a`, `${F}/b`)).rejects.toMatchObject({ name: "ConflictError" });
    expect(await gate.copy(`${F}/none`, `${F}/c`)).toBe(false);
    expect(str(await gate.download(`${F}/b`))).toBe("B");
  });
  it("sealing reaches the provider behind the gate", async () => {
    const { gate, provider } = await encrypted();
    gate.sealWith((p: any) => { p.upload = p.uploadFile = async () => { throw new Error("sealed"); }; });
    await expect(gate.upload(`${F}/a`, "x")).rejects.toThrow();
    await expect(provider.upload(`${F}/a`, "x")).rejects.toThrow("sealed");
  });
  it("the rest of the contract is passed on", async () => {
    const { gate, provider } = await encrypted();
    expect(await gate.serverTime(`${F}/manifest.json`)).toBe(1766750000000);
    expect(cloud.requests.pop()!.path).toBe(manifestPath());
    delete provider.serverTime;
    expect(await gate.serverTime(`${F}/manifest.json`)).toBeNull();
    expect(await gate.getQuota()).toEqual({ used: 1, total: 2 });
    expect((await gate.refreshToken()).accessToken).toBe("t2");
    expect((await gate.authenticate()).accessToken).toBe("t");
    expect([gate.isAuthenticated(), gate.getIcon(), gate.atomicVersions]).toEqual([true, "icon", true]);
    expect(() => gated(gate, KEY, F)).toThrow("behind a gate");
    expect(JSON.stringify(Object.keys(gate))).not.toMatch(/inner|record/);
  });
});
