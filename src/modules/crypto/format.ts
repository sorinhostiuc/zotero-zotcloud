/**
 * Format of an encrypted cloud folder, version 1. Only Web Crypto, no input or
 * output: the callers move the bytes. All numbers are big-endian.
 *
 * Keys: root = PBKDF2-SHA-256(NFKC passphrase, salt, iterations), 256 bits;
 *   each key = HKDF-SHA-256(root, salt = folderId, info = "zotcloud/v1/<purpose>"),
 *   purposes: content, name-mac, name-enc, check.
 * Header (encryption.json, plain text): the parameters and
 *   check = HMAC(check key, parameters), so altering one is noticed.
 * Name: padded = name, 0x80, zeros; tag = HMAC(name-mac, parent path, 0, padded)[0..16];
 *   stored = base64url(tag, AES-256-CTR(name-enc, counter = tag, padded)).
 * Object: magic(8) salt(32) nonce(12), then chunks of 1 MiB of
 *   [sequence(8) size(8) content], each AES-256-GCM with
 *   key = HKDF(content key, salt, "zotcloud/v1/object"), iv = nonce XOR number,
 *   associated data = "zotcloud/v1/chunk" 0 folderId number(4) last(1) magic salt nonce path.
 */
import { CancelToken } from "../core/transfer-monitor";
import { EncryptedDataError, EncryptionError } from "./errors";
import { say } from "./messages";

export const HEADER_NAME = "encryption.json";
export const FORMAT = "zotcloud-encryption";
export const VERSION = 1;
export const MIN_ITERATIONS = 600_000;
/** More than this only serves to keep the computer busy. */
export const MAX_ITERATIONS = 10_000_000;
const MAX_HEADER_CHARS = 4096;
/** Lengths of sealed names: 16 bytes and 80, 112, 144 or 160 more, in base64url. */
const SEALED_NAME = /^(?:[\w-]{128}|[\w-]{171}|[\w-]{214}|[\w-]{235})$/;

/** Such as a SHA-512 in hexadecimal. Encryption makes a name like that less than once in 10^28. */
const FOREIGN_NAME = /^(?:[\da-fA-F]+|[^A-Z]+|[^a-z]+)$/;

/** Has the form of a name in an encrypted folder. Needs no key, so it proves nothing about who wrote it. */
export const looksSealed = (name: string): boolean => SEALED_NAME.test(name) && !FOREIGN_NAME.test(name);

/** "ZCLENC", 0, version */
const MAGIC = new Uint8Array([0x5a, 0x43, 0x4c, 0x45, 0x4e, 0x43, 0x00, VERSION]);
const SALT = 32;
const NONCE = 12;
const TAG = 16;
export const OBJECT_HEADER = MAGIC.length + SALT + NONCE;
/** Inside the encrypted part: sequence number and length of the content. */
const PREAMBLE = 16;
export const CHUNK = 1024 * 1024;
/** Chunk numbers are 32 bits long; this is far below. */
const MAX_CHUNKS = 2 ** 24;

const utf8 = (s: string) => new TextEncoder().encode(s);

export function join(...parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""));
}

/** Null unless `text` is the one canonical encoding of its bytes. */
function fromBase64(text: string): Uint8Array | null {
  try {
    const bytes = Uint8Array.from(atob(text), c => c.charCodeAt(0));
    return toBase64(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

// --- Header and keys ---

export interface FolderHeader {
  folderId: Uint8Array;
  salt: Uint8Array;
  iterations: number;
  check: Uint8Array;
}

export interface FolderKeys {
  folderId: Uint8Array;
  /** HKDF key from which each object gets its own AES key. */
  content: CryptoKey;
  nameMac: CryptoKey;
  nameKey: CryptoKey;
}

/** The parameters covered by the key check, in one fixed form. */
function checked(folderId: Uint8Array, salt: Uint8Array, iterations: number): Uint8Array {
  return utf8(JSON.stringify([FORMAT, VERSION, toBase64(folderId), "PBKDF2-SHA-256", toBase64(salt), iterations]));
}

/** Same characters typed on different systems give the same bytes. */
const passphraseBytes = (passphrase: string) => utf8(passphrase.normalize("NFKC"));

async function derive(
  passphrase: string, folderId: Uint8Array, salt: Uint8Array, iterations: number,
): Promise<{ keys: FolderKeys; check: CryptoKey }> {
  const { subtle } = crypto;
  const typed = await subtle.importKey("raw", passphraseBytes(passphrase) as BufferSource, "PBKDF2", false, ["deriveBits"]);
  const root = await subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, typed, 256,
  );
  const master = await subtle.importKey("raw", root, "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdf = (purpose: string) => ({
    name: "HKDF", hash: "SHA-256", salt: folderId as BufferSource, info: utf8(`zotcloud/v1/${purpose}`) as BufferSource,
  });
  const hmac = { name: "HMAC", hash: "SHA-256", length: 256 };
  const [content, nameMac, nameKey, check] = await Promise.all([
    subtle.deriveBits(hkdf("content"), master, 256)
      .then(bits => subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"])),
    subtle.deriveKey(hkdf("name-mac"), master, hmac, false, ["sign"]),
    subtle.deriveKey(hkdf("name-enc"), master, { name: "AES-CTR", length: 256 }, false, ["encrypt", "decrypt"]),
    subtle.deriveKey(hkdf("check"), master, hmac, false, ["sign", "verify"]),
  ]);
  return { keys: { folderId, content, nameMac, nameKey }, check };
}

export async function createHeader(
  passphrase: string, iterations = MIN_ITERATIONS,
): Promise<{ text: string; keys: FolderKeys }> {
  const folderId = crypto.getRandomValues(new Uint8Array(16));
  const salt = crypto.getRandomValues(new Uint8Array(SALT));
  const { keys, check } = await derive(passphrase, folderId, salt, iterations);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", check, checked(folderId, salt, iterations) as BufferSource));
  const text = JSON.stringify({
    format: FORMAT,
    version: VERSION,
    folderId: toBase64(folderId),
    kdf: { name: "PBKDF2-SHA-256", salt: toBase64(salt), iterations },
    check: toBase64(mac),
  }, null, 2);
  return { text, keys };
}

/** The header comes from the server: anything not exactly as written is refused. */
export function parseHeader(text: string): FolderHeader {
  const refuse = (id: string) => new EncryptionError(say(id));
  if (text.length > MAX_HEADER_CHARS) throw refuse("zotcloud-enc-header-invalid");
  let raw: any;
  try { raw = JSON.parse(text); } catch { /* refused below */ }
  if (!raw || typeof raw !== "object" || raw.format !== FORMAT) throw refuse("zotcloud-enc-header-invalid");
  if (raw.version !== VERSION) throw refuse("zotcloud-enc-header-version");
  const fields = (o: any) => (o && typeof o === "object" ? Object.keys(o).sort().join() : "");
  const bytes = (value: unknown, length: number) => {
    const decoded = typeof value === "string" ? fromBase64(value) : null;
    if (decoded?.length !== length) throw refuse("zotcloud-enc-header-invalid");
    return decoded;
  };
  if (fields(raw) !== "check,folderId,format,kdf,version" || fields(raw.kdf) !== "iterations,name,salt") {
    throw refuse("zotcloud-enc-header-invalid");
  }
  const { name, iterations } = raw.kdf;
  // A server must not be able to make the passphrase cheaper to guess.
  if (
    name !== "PBKDF2-SHA-256" || !Number.isInteger(iterations) ||
    iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS
  ) throw refuse("zotcloud-enc-header-kdf");
  return {
    folderId: bytes(raw.folderId, 16), salt: bytes(raw.kdf.salt, SALT), iterations, check: bytes(raw.check, 32),
  };
}

/** Null if the passphrase does not belong to this header (or the header was altered). */
export async function openHeader(text: string, passphrase: string): Promise<FolderKeys | null> {
  const { folderId, salt, iterations, check } = parseHeader(text);
  const derived = await derive(passphrase, folderId, salt, iterations);
  const valid = await crypto.subtle.verify(
    "HMAC", derived.check, check as BufferSource, checked(folderId, salt, iterations) as BufferSource,
  );
  return valid ? derived.keys : null;
}

// --- Names ---

/** Padded, so that nearly all names have the same length on the server. */
const NAME_MIN = 80;
const NAME_STEP = 32;
const NAME_MAX = 160;

async function nameTag(keys: FolderKeys, parent: string, padded: Uint8Array): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign("HMAC", keys.nameMac, join(utf8(`${parent}\0`), padded) as BufferSource);
  return new Uint8Array(mac).slice(0, 16);
}

const nameCipher = (tag: Uint8Array) => ({ name: "AES-CTR", counter: tag as BufferSource, length: 128 });

/**
 * Name on the server for `name` inside the folder `parent` (both as the caller
 * knows them). The same name in another folder gives something unrelated.
 */
export async function sealName(keys: FolderKeys, parent: string, name: string): Promise<string> {
  const bytes = utf8(name);
  if (bytes.length + 1 > NAME_MAX) throw new EncryptionError(say("zotcloud-enc-name-too-long"));
  const size = Math.max(NAME_MIN, NAME_MIN + Math.ceil((bytes.length + 1 - NAME_MIN) / NAME_STEP) * NAME_STEP);
  const padded = new Uint8Array(Math.min(size, NAME_MAX));
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const tag = await nameTag(keys, parent, padded);
  const hidden = await crypto.subtle.encrypt(nameCipher(tag), keys.nameKey, padded as BufferSource);
  return toBase64(join(tag, new Uint8Array(hidden))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Null if this name was not made with these keys for this folder. */
export async function openName(keys: FolderKeys, parent: string, stored: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{128,240}$/.test(stored)) return null;
  const text = stored.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = fromBase64(text + "=".repeat((4 - text.length % 4) % 4));
  if (!bytes) return null;
  const tag = bytes.slice(0, 16);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt(nameCipher(tag), keys.nameKey, bytes.slice(16) as BufferSource));
  if (!equal(tag, await nameTag(keys, parent, padded))) return null;
  return new TextDecoder().decode(padded.subarray(0, padded.lastIndexOf(0x80)));
}

// --- Objects ---

/** Size on the server of a content of `size` bytes. */
export function storedSize(size: number): number {
  const payload = size + PREAMBLE;
  return OBJECT_HEADER + payload + Math.ceil(payload / CHUNK) * TAG;
}

/** Size of the content, or 0 ("unknown") if no object can have this stored size. */
export function contentSize(stored: number): number {
  const body = stored - OBJECT_HEADER;
  const size = body - Math.ceil(body / (CHUNK + TAG)) * TAG - PREAMBLE;
  return size >= 0 && storedSize(size) === stored ? size : 0;
}

function objectKey(keys: FolderKeys, salt: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: utf8("zotcloud/v1/object") as BufferSource },
    keys.content, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

/** Each chunk is tied to its object, place, number, and to being the last one or not. */
function chunkParams(keys: FolderKeys, header: Uint8Array, path: string, index: number, last: boolean) {
  const iv = header.slice(MAGIC.length + SALT);
  const view = new DataView(iv.buffer);
  view.setUint32(8, (view.getUint32(8) ^ index) >>> 0);
  const place = new Uint8Array(5);
  new DataView(place.buffer).setUint32(0, index);
  place[4] = last ? 1 : 0;
  return {
    name: "AES-GCM",
    iv: iv as BufferSource,
    additionalData: join(utf8("zotcloud/v1/chunk\0"), keys.folderId, place, header, utf8(path)) as BufferSource,
    tagLength: TAG * 8,
  };
}

/** `read` returns exactly the bytes [offset, offset + length). */
export type ReadPiece = (offset: number, length: number) => Promise<Uint8Array> | Uint8Array;
/** Called in order, without gaps. */
export type WritePiece = (bytes: Uint8Array) => Promise<void> | void;

/**
 * Encrypt a content of `size` bytes for `path`, one chunk in memory at a time.
 * `sequence` is 0 for a file that is written once.
 */
export async function sealObject(
  keys: FolderKeys, path: string, sequence: number, size: number,
  read: ReadPiece, write: WritePiece, token?: CancelToken,
): Promise<void> {
  const header = join(MAGIC, crypto.getRandomValues(new Uint8Array(SALT + NONCE)));
  const key = await objectKey(keys, header.slice(MAGIC.length, MAGIC.length + SALT));
  const payload = size + PREAMBLE;
  const chunks = Math.ceil(payload / CHUNK);
  if (chunks > MAX_CHUNKS) throw new EncryptionError(say("zotcloud-enc-file-too-large"));
  await write(header);
  for (let i = 0; i < chunks; i++) {
    token?.throwIfCancelled();
    const start = i * CHUNK;
    const end = Math.min(payload, start + CHUNK);
    let plain: Uint8Array;
    if (i === 0) {
      const preamble = new Uint8Array(PREAMBLE);
      const view = new DataView(preamble.buffer);
      view.setBigUint64(0, BigInt(sequence));
      view.setBigUint64(8, BigInt(size));
      plain = join(preamble, await read(0, end - PREAMBLE));
    } else {
      plain = await read(start - PREAMBLE, end - start);
    }
    // e.g. the local file became shorter while it was read
    if (plain.length !== end - start) throw new Error(`${path}: the content changed while it was encrypted`);
    const params = chunkParams(keys, header, path, i, i === chunks - 1);
    await write(new Uint8Array(await crypto.subtle.encrypt(params, key, plain as BufferSource)));
  }
}

/** The opposite. Whatever `write` received is worthless if this throws. */
export async function openObject(
  keys: FolderKeys, path: string, stored: number,
  read: ReadPiece, write: WritePiece, token?: CancelToken,
): Promise<{ sequence: number; size: number }> {
  const damaged = () => new EncryptedDataError(path);
  if (stored < OBJECT_HEADER + PREAMBLE + TAG) throw damaged();
  const header = new Uint8Array(await read(0, OBJECT_HEADER)); // a copy
  if (!equal(header.slice(0, MAGIC.length), MAGIC)) throw damaged();
  const key = await objectKey(keys, header.slice(MAGIC.length, MAGIC.length + SALT));
  const chunks = Math.ceil((stored - OBJECT_HEADER) / (CHUNK + TAG));
  let sequence = 0, size = 0;
  for (let i = 0; i < chunks; i++) {
    token?.throwIfCancelled();
    const start = OBJECT_HEADER + i * (CHUNK + TAG);
    const sealed = await read(start, Math.min(stored - start, CHUNK + TAG));
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(await crypto.subtle.decrypt(
        chunkParams(keys, header, path, i, i === chunks - 1), key, sealed as BufferSource));
    } catch {
      throw damaged();
    }
    if (i === 0) {
      const view = new DataView(plain.buffer);
      sequence = Number(view.getBigUint64(0));
      size = Number(view.getBigUint64(8));
      if (storedSize(size) !== stored) throw damaged();
      plain = plain.subarray(PREAMBLE);
    }
    await write(plain);
  }
  return { sequence, size };
}

export async function sealBytes(
  keys: FolderKeys, path: string, sequence: number, content: Uint8Array, token?: CancelToken,
): Promise<Uint8Array> {
  const result = new Uint8Array(storedSize(content.length));
  let at = 0;
  await sealObject(keys, path, sequence, content.length,
    (offset, length) => content.subarray(offset, offset + length),
    (bytes) => { result.set(bytes, at); at += bytes.length; }, token);
  return result;
}

export async function openBytes(
  keys: FolderKeys, path: string, stored: Uint8Array, token?: CancelToken,
): Promise<{ sequence: number; content: Uint8Array }> {
  // openObject() accepts no other size than this one.
  const content = new Uint8Array(contentSize(stored.length));
  let at = 0;
  const { sequence } = await openObject(keys, path, stored.length,
    (offset, length) => stored.subarray(offset, offset + length),
    (bytes) => { content.set(bytes, at); at += bytes.length; }, token);
  return { sequence, content };
}

// --- Passphrase quality ---

export const MIN_PASSPHRASE = 12;

const COMMON = ["password", "passphrase", "parola", "zotero", "zotcloud", "qwerty", "123456", "abcdef", "letmein", "iloveyou"];

/** Id of the message that says what is wrong, or null. Only for a new passphrase. */
export function passphraseProblem(passphrase: string, again: string): string | null {
  const characters = Array.from(passphrase);
  if (characters.length < MIN_PASSPHRASE) return "zotcloud-enc-passphrase-short";
  let rest = passphrase.toLowerCase();
  for (const word of COMMON) rest = rest.split(word).join("");
  if (new Set(rest).size < 6 || (/^\d+$/.test(passphrase) && characters.length < 20)) {
    return "zotcloud-enc-passphrase-simple";
  }
  return passphrase === again ? null : "zotcloud-enc-passphrase-differs";
}
