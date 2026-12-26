/**
 * Run the suites of the engine through an encrypted folder:
 *   ZOTCLOUD_TEST_ENCRYPTED=1 npx vitest run
 *
 * The engine talks to the real gate. Behind it, everything is opened with the
 * node:crypto version of the format before it reaches the cloud of the test, so
 * what a test says about paths, contents, faults and requests stays the same.
 */
import { createDecipheriv, randomBytes, webcrypto } from "node:crypto";
import { ReferenceKeys, referenceKeys, referenceName, referenceOpen, referenceSeal } from "./reference-crypto";

export const ENCRYPTED = process.env.ZOTCLOUD_TEST_ENCRYPTED === "1";
/** One test can ask for it as well. */
export const mode = { encrypted: ENCRYPTED };
const PASS = "patru cuvinte fara legatura";

let header = "", keys: ReferenceKeys;
function prepareHeader(): void {
  if (header) return;
  const raw = {
    format: "zotcloud-encryption", version: 1, folderId: randomBytes(16).toString("base64"),
    kdf: { name: "PBKDF2-SHA-256", salt: randomBytes(32).toString("base64"), iterations: 600000 }, check: "",
  };
  keys = referenceKeys(JSON.stringify(raw), PASS);
  raw.check = keys.check;
  header = JSON.stringify(raw);
}

// The same passphrase for hundreds of clients: derive it once.
const derived = new Map<string, Promise<ArrayBuffer>>();
/** Encryption takes real time. A test with a clock of its own must not let it run meanwhile. */
export const working = { now: 0, /** ms that one encryption takes, on the clock of the test. */ sealing: null as null | ((content: string) => number) };
const counted = async (work: Promise<unknown>) => {
  working.now++;
  try { return await work; } finally { working.now--; }
};
const subtle: any = new Proxy(webcrypto.subtle, {
  get(target: any, name) {
    if (name === "deriveBits") {
      return (how: any, key: any, bits: number) => {
        if (how.name !== "PBKDF2") return target.deriveBits(how, key, bits);
        const id = Buffer.from(how.salt).toString("hex");
        if (!derived.has(id)) derived.set(id, counted(target.deriveBits(how, key, bits)) as Promise<ArrayBuffer>);
        return derived.get(id)!.then(b => b.slice(0));
      };
    }
    if (name === "encrypt" && working.sealing) {
      return async (how: any, key: any, data: Uint8Array) => {
        const ms = how.name === "AES-GCM" && working.sealing!(new TextDecoder().decode(data));
        if (ms) await new Promise(resolve => setTimeout(resolve, ms));
        return counted(target.encrypt(how, key, data));
      };
    }
    return typeof target[name] === "function" ? (...args: any[]) => counted(target[name](...args)) : target[name];
  },
});
export const testCrypto = (more: object = {}) =>
  ({ subtle, getRandomValues: (a: any) => webcrypto.getRandomValues(a), randomUUID: () => webcrypto.randomUUID(), ...more });

function openName(parent: string, stored: string): string {
  const all = Buffer.from(stored, "base64url");
  const d = createDecipheriv("aes-256-ctr", keys.nameEnc, all.subarray(0, 16));
  const padded = Buffer.concat([d.update(all.subarray(16)), d.final()]);
  const name = padded.subarray(0, padded.lastIndexOf(0x80)).toString();
  if (referenceName(keys, parent, name, padded.length) !== stored) throw new Error(`Not an encrypted name: ${stored}`);
  return name;
}

let sequence = 2 ** 50;
const wrapped = new WeakMap<object, Map<string, { sealed: Buffer; content: Buffer }>>();

/** Give this profile an encrypted folder, and return what the engine is to be connected to. */
export function sealed(provider: any, folder: string, key = "webdav", shared: object = provider): any {
  if (!mode.encrypted) return provider;
  prepareHeader();
  if (globalThis.crypto?.subtle !== subtle) Object.defineProperty(globalThis, "crypto", { configurable: true, writable: true, value: testCrypto() });
  const clean = folder.replace(/\/$/, "");
  Zotero.Prefs.set(`extensions.zotcloud.encryption.${key}`, JSON.stringify({ state: "encrypted", folder: clean, header }));
  const login = { origin: "chrome://zotcloud", password: PASS, username: "" };
  (globalThis as any).Services.logins = {
    isLoggedIn: true, searchLoginsAsync: async (q: any) => [{ ...login, httpRealm: q.httpRealm }],
    findLogins: (_o: any, _f: any, r: string) => [{ ...login, httpRealm: r }], addLoginAsync: async () => {}, modifyLogin() {}, removeLogin() {},
  };
  if (!wrapped.has(shared)) wrapped.set(shared, new Map());
  const kept = wrapped.get(shared)!;

  const plain = (path: string): { path: string; relative: string } => {
    let relative = "";
    for (const part of path.slice(clean.length + 1).split("/").filter(Boolean)) {
      const name = openName(relative, part);
      relative = relative ? `${relative}/${name}` : name;
    }
    return { path: relative ? `${clean}/${relative}` : clean, relative };
  };
  const seal = (relative: string, data: ArrayBuffer): ArrayBuffer => {
    const content = Buffer.from(data);
    // A login page instead of a list: nobody without the key can seal that.
    if (/manifest\.json$/.test(relative) && content.toString("latin1", 0, 6) === "<html>") return data;
    const last = kept.get(relative);
    const out = last?.content.equals(content) ? last.sealed
      : referenceSeal(keys, relative, /_?manifest\.json$/.test(relative) ? ++sequence : 0, content);
    return new Uint8Array(out).buffer;
  };
  const open = (relative: string, data: any): ArrayBuffer => {
    const bytes = Buffer.from(data);
    const { content, sequence: number } = referenceOpen(keys, relative, bytes);
    sequence = Math.max(sequence, number); // what a test puts there afterwards is newer
    kept.set(relative, { sealed: bytes, content });
    return new Uint8Array(content).buffer;
  };
  const size = (n: number) => { const p = n + 16; return 52 + p + 16 * Math.ceil(p / (1024 * 1024)); };
  const describe = (parent: string, info: any) => info && ({
    ...info, name: info.name && referenceName(keys, parent, info.name), size: info.isDirectory || info.size === undefined ? info.size : size(info.size),
  });
  const isHeader = (path: string) => path === `${clean}/encryption.json`;
  const parentOf = (relative: string) => relative.split("/").slice(0, -1).join("/");
  return new Proxy(provider, {
    get(target, name: string) {
      const method = target[name];
      if (typeof method !== "function") return method;
      const call = (...args: any[]) => method.apply(target, args);
      switch (name) {
        case "download": return async (path: string, ...rest: any[]) => {
          if (isHeader(path)) return new TextEncoder().encode(header).buffer;
          const p = plain(path);
          return seal(p.relative, await call(p.path, ...rest));
        };
        case "readVersioned": return async (path: string) => {
          if (isHeader(path)) return { data: new TextEncoder().encode(header).buffer, version: "h" };
          const p = plain(path);
          const { data, version } = await call(p.path);
          return { data: seal(p.relative, data), version };
        };
        case "upload": return async (path: string, data: any, ...rest: any[]) => {
          const p = plain(path);
          return describe(parentOf(p.relative), await call(p.path, open(p.relative, data), ...rest));
        };
        case "writeVersioned": return async (path: string, data: any, expected: any) => {
          const p = plain(path);
          const before = kept.get(p.relative);
          try { return await call(p.path, open(p.relative, data), expected); } catch (err) {
            if (before) kept.set(p.relative, before); else kept.delete(p.relative);
            throw err;
          }
        };
        case "getFileInfo": return async (path: string) => {
          const p = plain(path);
          return describe(parentOf(p.relative), await call(p.path));
        };
        case "list": return async (path: string) => {
          const p = plain(path);
          return (await call(p.path)).map((entry: any) => describe(p.relative, entry));
        };
        case "delete": case "mkdir": case "exists": case "serverTime": return async (path: string) => call(plain(path).path);
        case "copy": case "move": case "uploadFile": case "downloadFile": return () => { throw new Error(`${name} must not reach the service`); };
        default: return call;
      }
    },
  });
}
