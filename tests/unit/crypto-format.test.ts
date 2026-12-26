import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import vectors from "./fixtures/encryption-v1.json";
import {
  CHUNK, contentSize, createHeader, FolderKeys, MAX_ITERATIONS, MIN_ITERATIONS, openBytes, openHeader, openName,
  parseHeader, passphraseProblem, sealBytes, sealName, storedSize,
} from "../../src/modules/crypto/format";
import { ReferenceKeys, referenceKeys, referenceName, referenceOpen, referenceSeal } from "./reference-crypto";

const PASS = "patru cuvinte fara legatura";
const text = (s: string) => new TextEncoder().encode(s);
const base64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + Math.floor(i / 251)) % 256);
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

let header: string, keys: FolderKeys, reference: ReferenceKeys;
beforeAll(async () => {
  ({ text: header, keys } = await createHeader(PASS));
  reference = referenceKeys(header, PASS);
});

describe("known answers made in Python", () => {
  let known: FolderKeys;
  beforeAll(async () => { known = (await openHeader(vectors.header, vectors.passphrase))!; });

  it("header, and the passphrase in another Unicode form", async () => {
    expect(known).not.toBeNull();
    expect(await openHeader(vectors.header, vectors.passphrase.normalize("NFKD"))).not.toBeNull();
    expect(await openHeader(vectors.header, `${vectors.passphrase} `)).toBeNull();
  });
  it("names", async () => {
    for (const { parent, name, stored } of vectors.names) {
      expect(await sealName(known, parent, name)).toBe(stored);
      expect(await openName(known, parent, stored)).toBe(name);
    }
  });
  it("objects", async () => {
    const { path, sequence, content, stored } = vectors.small;
    const opened = await openBytes(known, path, base64(stored));
    expect(opened.sequence).toBe(sequence);
    expect(same(opened.content, base64(content))).toBe(true);
    // The large one is rebuilt by the Node reference, which must agree with Python byte for byte.
    const big = pattern(2 * CHUNK + 1000);
    expect(createHash("sha256").update(big).digest("hex")).toBe(vectors.large.sha256);
    const head = Buffer.concat([Buffer.from("5a434c454e430001", "hex"), Buffer.from(Array.from({ length: 32 }, (_, i) => 32 + i)),
      Buffer.from([200, 201, 202, 203, 204, 205, 206, 207, 255, 255, 255, 254])]);
    const sealed = referenceSeal(referenceKeys(vectors.header, vectors.passphrase), vectors.large.path, 0, big, head);
    expect(createHash("sha256").update(sealed).digest("hex")).toBe(vectors.large.storedSha256);
    expect(same((await openBytes(known, vectors.large.path, sealed)).content, big)).toBe(true);
  });
});

describe("against node:crypto", () => {
  it("header check", () => {
    expect(JSON.parse(header).check).toBe(reference.check);
    expect(JSON.parse(header).kdf.iterations).toBeGreaterThanOrEqual(600000);
  });
  it.each([0, 1, 100, CHUNK - 17, CHUNK - 16, CHUNK - 15, CHUNK, 2 * CHUNK - 16, 2 * CHUNK + 5])("content of %i bytes, both ways", async (size) => {
    const content = pattern(size);
    const sealed = await sealBytes(keys, "a/ș.pdf", 42, content);
    expect(sealed.length).toBe(storedSize(size));
    expect(contentSize(sealed.length)).toBe(size);
    const there = referenceOpen(reference, "a/ș.pdf", sealed);
    expect([there.sequence, same(there.content, content)]).toEqual([42, true]);
    const back = await openBytes(keys, "a/ș.pdf", referenceSeal(reference, "a/ș.pdf", 7, content));
    expect([back.sequence, same(back.content, content)]).toEqual([7, true]);
  });
  it("names", async () => {
    expect(await sealName(keys, "x/y", "nume.pdf")).toBe(referenceName(reference, "x/y", "nume.pdf"));
  });
});

const rejected = (path: string, bytes: Uint8Array, k = keys) =>
  expect(openBytes(k, path, bytes)).rejects.toMatchObject({ name: "EncryptedDataError" });

describe("altered objects", () => {
  it("any single byte", async () => {
    const sealed = await sealBytes(keys, "p", 5, text("MARKER content"));
    for (let i = 0; i < sealed.length; i++) {
      const bad = sealed.slice();
      bad[i] ^= 1;
      await rejected("p", bad);
    }
  });
  it("cut at any length, or made longer", async () => {
    const sealed = await sealBytes(keys, "p", 5, text("MARKER content"));
    for (let n = 0; n < sealed.length; n++) await rejected("p", sealed.slice(0, n));
    await rejected("p", new Uint8Array([...sealed, 0]));
  });
  it("chunks removed, exchanged, repeated, or taken from another object", async () => {
    const S = CHUNK + 16, H = 52;
    const content = pattern(3 * CHUNK - 16); // three full chunks
    const a = await sealBytes(keys, "p", 0, content), b = await sealBytes(keys, "p", 0, content);
    const part = (o: Uint8Array, i: number) => o.slice(H + i * S, H + (i + 1) * S);
    const build = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat([a.slice(0, H), ...parts]));
    expect(same(build(part(a, 0), part(a, 1), part(a, 2)), a)).toBe(true);
    await rejected("p", build(part(a, 0), part(a, 1)));
    await rejected("p", build(part(a, 0)));
    await rejected("p", build(part(a, 1), part(a, 0), part(a, 2)));
    await rejected("p", build(part(a, 0), part(a, 2), part(a, 1)));
    await rejected("p", build(part(a, 0), part(a, 1), part(a, 1)));
    await rejected("p", build(part(a, 0), part(b, 1), part(a, 2)));
    await rejected("p", build(part(a, 0), part(a, 1), part(a, 2), part(a, 2)));
  }, 20000);
  it("moved to another path or another folder, or opened with another passphrase", async () => {
    const sealed = await sealBytes(keys, "attachments/a.pdf", 0, text("x"));
    await rejected("attachments/b.pdf", sealed);
    await rejected("a.pdf", sealed);
    // Same keys, only another folder id: it must be bound by itself.
    await rejected("attachments/a.pdf", sealed, { ...keys, folderId: new Uint8Array(16) });
    await rejected("attachments/a.pdf", sealed, (await createHeader(PASS)).keys);
    await rejected("attachments/a.pdf", sealed, (await openHeader(vectors.header, vectors.passphrase))!);
  });
  it("plain text is never taken for content", async () => {
    await rejected("p", text(JSON.stringify({ devices: {}, filler: "x".repeat(500) })));
  });
  it("salt and nonce are new for each object", async () => {
    const heads = await Promise.all(Array.from({ length: 50 }, async () =>
      Buffer.from((await sealBytes(keys, "p", 0, text("same"))).slice(8, 52)).toString("hex")));
    expect(new Set(heads.map(h => h.slice(0, 64))).size).toBe(50);
    expect(new Set(heads.map(h => h.slice(64))).size).toBe(50);
  });
});

it("an object of a later version is refused, even when it is genuine", async () => {
  const head = Buffer.concat([Buffer.from("5a434c454e430002", "hex"), Buffer.alloc(44, 7)]);
  await rejected("a", referenceSeal(reference, "a", 0, text("x"), head));
});

describe("header from the server", () => {
  const changed = (change: (h: any) => void) => {
    const h = JSON.parse(header);
    change(h);
    return JSON.stringify(h);
  };
  const otherBytes = (n: number) => Buffer.alloc(n, 9).toString("base64");

  it.each<[string, (h: any) => void]>([
    ["unknown version", h => { h.version = 2; }],
    ["version as text", h => { h.version = "1"; }],
    ["other format", h => { h.format = "x"; }],
    ["fewer iterations", h => { h.kdf.iterations = MIN_ITERATIONS - 1; }],
    ["one iteration", h => { h.kdf.iterations = 1; }],
    ["too many iterations", h => { h.kdf.iterations = MAX_ITERATIONS + 1; }],
    ["fractional iterations", h => { h.kdf.iterations = MIN_ITERATIONS + 0.5; }],
    ["iterations as text", h => { h.kdf.iterations = "600000"; }],
    ["other KDF", h => { h.kdf.name = "PBKDF2-SHA-1"; }],
    ["short salt", h => { h.kdf.salt = otherBytes(8); }],
    ["empty salt", h => { h.kdf.salt = ""; }],
    ["short folder id", h => { h.folderId = otherBytes(4); }],
    ["short check", h => { h.check = otherBytes(4); }],
    ["no check", h => { delete h.check; }],
    ["an unknown field", h => { h.note = "hello"; }],
    ["an unknown KDF field", h => { h.kdf.memory = 1; }],
  ])("%s is refused", (_, change) => {
    expect(() => parseHeader(changed(change))).toThrow(expect.objectContaining({ name: "EncryptionError" }));
  });
  it.each(["", "null", "[]", "{", "\"x\"", " ".repeat(5000)])("%j is refused", (bad) => {
    expect(() => parseHeader(bad)).toThrow();
  });
  it("an oversized one is not even parsed", () => {
    expect(() => parseHeader(`${header}${" ".repeat(4097)}`)).toThrow("zotcloud-enc-header-invalid");
  });
  it("a weak header is refused even if made with the right passphrase", async () => {
    const weak = await createHeader(PASS, 1000);
    await expect(openHeader(weak.text, PASS)).rejects.toMatchObject({ name: "EncryptionError" });
  });
  it.each<[string, (h: any) => void]>([
    ["salt", h => { h.kdf.salt = otherBytes(32); }],
    ["folder id", h => { h.folderId = otherBytes(16); }],
    ["iterations", h => { h.kdf.iterations += 1; }],
    ["check", h => { h.check = otherBytes(32); }],
  ])("a changed %s does not open", async (_, change) => {
    expect(await openHeader(changed(change), PASS)).toBeNull();
  });
  it("a wrong passphrase does not open", async () => {
    expect(await openHeader(header, `${PASS}x`)).toBeNull();
  });
});

describe("names", () => {
  it("say nothing, all look alike, and depend on the folder", async () => {
    const names = ["manifest.json", "_manifest.json", "changelog", "snapshots", "1766750000123-abc.json", `${"ab".repeat(32)}.pdf`,
      "Popescu 2024 - Moartea.pdf"];
    const stored = await Promise.all(names.map(name => sealName(keys, "attachments", name)));
    for (const s of stored) expect(s).toMatch(/^[A-Za-z0-9_-]{128}$/);
    expect(new Set(stored).size).toBe(names.length);
    expect(new Set(stored.map(s => s.slice(0, 8))).size).toBe(names.length);
    expect(await sealName(keys, "attachments", names[0])).toBe(stored[0]);
    expect(await sealName(keys, "other", names[0])).not.toBe(stored[0]);
    for (const [i, s] of stored.entries()) {
      expect(await openName(keys, "attachments", s)).toBe(names[i]);
      expect(await openName(keys, "other", s)).toBeNull();
    }
  });
  it("an altered or foreign name is not recognised", async () => {
    const stored = await sealName(keys, "", "manifest.json");
    for (let i = 0; i < stored.length; i++) {
      const c = stored[i] === "A" ? "B" : "A";
      expect(await openName(keys, "", stored.slice(0, i) + c + stored.slice(i + 1))).toBeNull();
    }
    for (const plain of ["manifest.json", "changelog", "", "A".repeat(128), `${stored}A`]) {
      expect(await openName(keys, "", plain)).toBeNull();
    }
  });
  it("up to 159 bytes; longer is refused, never shortened", async () => {
    for (const n of [79, 80, 111, 112, 143, 144, 159]) {
      const stored = await sealName(keys, "", "n".repeat(n));
      expect(stored.length).toBeLessThanOrEqual(240);
      expect(await openName(keys, "", stored)).toBe("n".repeat(n));
    }
    await expect(sealName(keys, "", "n".repeat(160))).rejects.toMatchObject({ name: "EncryptionError" });
    await expect(sealName(keys, "", "ș".repeat(80))).rejects.toMatchObject({ name: "EncryptionError" });
  });
});

it("a new passphrase must be long, varied and typed twice", () => {
  expect(passphraseProblem("scurta", "scurta")).toBe("zotcloud-enc-passphrase-short");
  for (const weak of ["aaaaaaaaaaaaaaa", "passwordpassword", "Zotcloud123456", "1234567890123", "abababababab"]) {
    expect(passphraseProblem(weak, weak)).toBe("zotcloud-enc-passphrase-simple");
  }
  expect(passphraseProblem(PASS, `${PASS} `)).toBe("zotcloud-enc-passphrase-differs");
  expect(passphraseProblem(PASS, PASS)).toBeNull();
});
