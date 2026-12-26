/** The encryption format written a second time, with node:crypto and nothing of ZotCloud. */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, pbkdf2Sync, randomBytes } from "node:crypto";

const CHUNK = 1024 * 1024;
const MAGIC = Buffer.from("5a434c454e430001", "hex");

export function referenceKeys(headerText: string, passphrase: string) {
  const header = JSON.parse(headerText);
  const folderId = Buffer.from(header.folderId, "base64");
  const root = pbkdf2Sync(passphrase.normalize("NFKC"), Buffer.from(header.kdf.salt, "base64"), header.kdf.iterations, 32, "sha256");
  const key = (purpose: string) => Buffer.from(hkdfSync("sha256", root, folderId, `zotcloud/v1/${purpose}`, 32));
  const parameters = JSON.stringify([header.format, header.version, header.folderId, header.kdf.name, header.kdf.salt, header.kdf.iterations]);
  return {
    folderId, content: key("content"), nameMac: key("name-mac"), nameEnc: key("name-enc"),
    check: createHmac("sha256", key("check")).update(parameters).digest("base64"),
  };
}
export type ReferenceKeys = ReturnType<typeof referenceKeys>;

export function referenceName(keys: ReferenceKeys, parent: string, name: string, size = 80): string {
  const padded = Buffer.concat([Buffer.from(name), Buffer.from([0x80])], size);
  const tag = createHmac("sha256", keys.nameMac).update(parent).update("\0").update(padded).digest().subarray(0, 16);
  return Buffer.concat([tag, createCipheriv("aes-256-ctr", keys.nameEnc, tag).update(padded)]).toString("base64url");
}

function chunk(keys: ReferenceKeys, head: Buffer, path: string, i: number, last: boolean) {
  const key = Buffer.from(hkdfSync("sha256", keys.content, head.subarray(8, 40), "zotcloud/v1/object", 32));
  const iv = Buffer.from(head.subarray(40, 52));
  iv.writeUInt32BE((iv.readUInt32BE(8) ^ i) >>> 0, 8);
  const place = Buffer.alloc(5);
  place.writeUInt32BE(i);
  place[4] = last ? 1 : 0;
  return { key, iv, aad: Buffer.concat([Buffer.from("zotcloud/v1/chunk\0"), keys.folderId, place, head, Buffer.from(path)]) };
}

export function referenceSeal(
  keys: ReferenceKeys, path: string, sequence: number, content: Uint8Array,
  head = Buffer.concat([MAGIC, randomBytes(44)]),
): Buffer {
  const preamble = Buffer.alloc(16);
  preamble.writeBigUInt64BE(BigInt(sequence), 0);
  preamble.writeBigUInt64BE(BigInt(content.length), 8);
  const payload = Buffer.concat([preamble, content]);
  const out = [head];
  for (let at = 0, i = 0; at < payload.length; at += CHUNK, i++) {
    const { key, iv, aad } = chunk(keys, head, path, i, at + CHUNK >= payload.length);
    const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(aad);
    out.push(cipher.update(payload.subarray(at, at + CHUNK)), cipher.final(), cipher.getAuthTag());
  }
  return Buffer.concat(out);
}

export function referenceOpen(keys: ReferenceKeys, path: string, stored: Uint8Array): { sequence: number; content: Buffer } {
  const all = Buffer.from(stored);
  const head = all.subarray(0, 52);
  if (!head.subarray(0, 8).equals(MAGIC)) throw new Error("magic");
  const out: Buffer[] = [];
  for (let at = 52, i = 0; at < all.length; at += CHUNK + 16, i++) {
    const sealed = all.subarray(at, at + CHUNK + 16);
    const { key, iv, aad } = chunk(keys, head, path, i, at + CHUNK + 16 >= all.length);
    const decipher = createDecipheriv("aes-256-gcm", key, iv).setAAD(aad).setAuthTag(sealed.subarray(-16));
    out.push(decipher.update(sealed.subarray(0, -16)), decipher.final());
  }
  const payload = Buffer.concat(out);
  return { sequence: Number(payload.readBigUInt64BE(0)), content: payload.subarray(16) };
}
