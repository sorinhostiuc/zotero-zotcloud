/**
 * Which cloud folders are encrypted, and the steps the user takes to connect
 * one. What this computer remembers decides, never the server: a folder known
 * to be encrypted stays so even if its header disappears.
 */
import { getSecret, removeSecret, setSecret } from "../core/credentials";
import type { CloudProvider } from "../providers/provider";
import { ConflictError } from "../utils/errors";
import { normalizeCloudFolder } from "../utils/remote-path";
import { isNotFoundError } from "../utils/transfer";
import { EncryptionError, PassphraseError } from "./errors";
import { createHeader, FolderKeys, HEADER_NAME, openHeader, openName, passphraseProblem } from "./format";
import { say } from "./messages";

const PREFIX = "extensions.zotcloud.encryption.";
const LEGACY_OPTION = "extensions.zotcloud.encryptData";

/** What was decided for one connection. No record: connected by an earlier version. */
export type FolderRecord =
  /** `header` is the text of encryption.json as first verified; not secret. */
  | { state: "encrypted"; folder: string; header: string }
  /** Chosen by the user, knowing that nothing is encrypted. */
  | { state: "plain"; folder: string }
  /** After Disconnect, or unreadable: nothing may be sent until connected again. */
  | { state: "closed" };

export const passphraseName = (key: string) => `ZotCloud encryption ${key}`;

export function folderRecord(key: string): FolderRecord | null {
  const text = Zotero.Prefs.get(PREFIX + key) as string | undefined;
  if (!text) return null;
  try {
    const record = JSON.parse(text);
    if (record.state === "encrypted" && typeof record.folder === "string" && typeof record.header === "string") return record;
    if (record.state === "plain" && typeof record.folder === "string") return record;
  } catch { /* closed */ }
  return { state: "closed" };
}

function saveRecord(key: string, record: FolderRecord): void {
  Zotero.Prefs.set(PREFIX + key, JSON.stringify(record));
}

/** The earlier option promised encryption and did nothing. Has the user decided since? */
export function awaitsDecision(key: string, folder: string): boolean {
  const record = folderRecord(key);
  if (record?.state === "plain" && record.folder === folder) return false;
  return record?.state !== "encrypted" && !!Zotero.Prefs.get(LEGACY_OPTION);
}

/** First choice for such a folder: go on without encryption, by an explicit click. */
export function continueUnencrypted(key: string, folder: string): void {
  if (folderRecord(key)?.state === "encrypted") throw new EncryptionError(say("zotcloud-enc-closed"));
  saveRecord(key, { state: "plain", folder: normalizeCloudFolder(folder) });
}

export async function forgetFolder(key: string): Promise<void> {
  saveRecord(key, { state: "closed" });
  await removeSecret(passphraseName(key));
}

// --- Connecting. `inner` is the provider itself: only this file and the gate may use it so. ---

export type FolderKind = "encrypted" | "empty" | "data";

async function readHeader(inner: CloudProvider, folder: string): Promise<string | null> {
  try {
    return new TextDecoder().decode(await inner.download(`${folder}/${HEADER_NAME}`));
  } catch (err) {
    if (isNotFoundError(err)) return null;
    throw err; // unknown is not "absent"
  }
}

async function namesIn(inner: CloudProvider, folder: string): Promise<string[]> {
  try {
    return (await inner.list(folder)).map(f => f.name);
  } catch (err) {
    if (isNotFoundError(err)) return [];
    throw err;
  }
}

/** What is at this place now, to show the right questions. */
export async function inspectFolder(inner: CloudProvider, cloudFolder: string): Promise<FolderKind> {
  const folder = normalizeCloudFolder(cloudFolder);
  if (await readHeader(inner, folder) !== null) return "encrypted";
  return (await namesIn(inner, folder)).length ? "data" : "empty";
}

export async function usePlainFolder(inner: CloudProvider, key: string, cloudFolder: string): Promise<void> {
  const folder = normalizeCloudFolder(cloudFolder);
  if (await readHeader(inner, folder) !== null) throw new EncryptionError(say("zotcloud-enc-folder-is-encrypted"));
  await removeSecret(passphraseName(key));
  saveRecord(key, { state: "plain", folder });
}

/** Returns false if the passphrase could only be kept until Zotero closes. */
async function adopt(key: string, folder: string, header: string, passphrase: string): Promise<boolean> {
  const saved = await setSecret(passphraseName(key), passphrase, "encryption");
  saveRecord(key, { state: "encrypted", folder, header });
  return saved;
}

/** Connect a folder that another device has already encrypted. */
export async function joinEncryptedFolder(
  inner: CloudProvider, key: string, cloudFolder: string, passphrase: string,
): Promise<boolean> {
  const folder = normalizeCloudFolder(cloudFolder);
  const header = await readHeader(inner, folder);
  if (header === null) throw new EncryptionError(say("zotcloud-enc-header-missing"));
  if (!passphrase) throw new PassphraseError(say("zotcloud-enc-needs-passphrase"));
  if (!await openHeader(header, passphrase)) throw new PassphraseError(say("zotcloud-enc-passphrase-wrong"));
  return adopt(key, folder, header, passphrase);
}

/**
 * Make a new encrypted folder. Refused if anything is there already: what is
 * stored unencrypted is never converted, moved or removed.
 */
export async function createEncryptedFolder(
  inner: CloudProvider, key: string, cloudFolder: string, passphrase: string, again: string,
  { settleMs = 2000 } = {},
): Promise<boolean> {
  const folder = normalizeCloudFolder(cloudFolder);
  const problem = passphraseProblem(passphrase, again);
  if (problem) throw new EncryptionError(say(problem));
  if ((await namesIn(inner, folder)).length) throw new EncryptionError(say("zotcloud-enc-folder-not-empty"));

  await inner.mkdir(folder);
  const path = `${folder}/${HEADER_NAME}`;
  const { text, keys } = await createHeader(passphrase);
  try {
    await inner.writeVersioned(path, text, null); // create only
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
  }
  // Two devices may both believe that they were first; the one stored wins.
  if (!inner.atomicVersions) await new Promise(resolve => setTimeout(resolve, settleMs));
  const stored = await readHeader(inner, folder);
  if (stored === null) throw new EncryptionError(say("zotcloud-enc-header-missing"));
  if (stored !== text) {
    if (!await openHeader(stored, passphrase)) throw new PassphraseError(say("zotcloud-enc-created-elsewhere"));
    return adopt(key, folder, stored, passphrase);
  }
  await refuseIfPlainArrived(inner, folder, keys, path);
  return adopt(key, folder, text, passphrase);
}

/** Something unencrypted was written while the header was: take the header back. */
async function refuseIfPlainArrived(
  inner: CloudProvider, folder: string, keys: FolderKeys, path: string,
): Promise<void> {
  const others = (await namesIn(inner, folder)).filter(name => name !== HEADER_NAME);
  const opened = await Promise.all(others.map(name => openName(keys, "", name)));
  // Another device already works in it: the header must stay, the rest is ignored.
  if (!others.length || opened.some(name => name !== null)) return;
  await inner.delete(path);
  throw new EncryptionError(say("zotcloud-enc-folder-not-empty"));
}

/** Enter the passphrase again on this computer, e.g. after it was lost or mistyped. */
export async function enterPassphrase(key: string, passphrase: string): Promise<boolean> {
  const record = folderRecord(key);
  if (record?.state !== "encrypted") throw new EncryptionError(say("zotcloud-enc-closed"));
  if (!await openHeader(record.header, passphrase)) throw new PassphraseError(say("zotcloud-enc-passphrase-wrong"));
  return setSecret(passphraseName(key), passphrase, "encryption");
}

/** The keys of a connection, from the saved passphrase and the header seen when it was connected. */
export async function unlockFolder(key: string, header: string): Promise<FolderKeys> {
  const passphrase = await getSecret(passphraseName(key)); // throws while the store is locked
  if (!passphrase) throw new PassphraseError(say("zotcloud-enc-passphrase-missing"));
  const keys = await openHeader(header, passphrase);
  if (!keys) throw new PassphraseError(say("zotcloud-enc-passphrase-wrong"));
  return keys;
}

/** The folder must still be what it was when it was connected. */
export async function checkHeader(inner: CloudProvider, folder: string, expected: string | null): Promise<void> {
  const header = await readHeader(inner, folder);
  if (expected === null) {
    if (header !== null) throw new EncryptionError(say("zotcloud-enc-folder-is-encrypted"));
  } else if (header === null) {
    throw new EncryptionError(say("zotcloud-enc-header-missing"));
  } else if (header !== expected) {
    throw new EncryptionError(say("zotcloud-enc-header-changed"));
  }
}

// --- Remembered versions, against a server that shows an older state ---

const SEEN_PREFIX = "extensions.zotcloud.encryptionSeen.";

/** Highest sequence number seen for each file that is rewritten in place. */
export class SeenVersions {
  private readonly pref: string;

  /** Per connection: the same folder may have been copied to another service, and stands still there. */
  constructor(folderId: Uint8Array, key: string) {
    this.pref = `${SEEN_PREFIX}${Array.from(folderId, b => b.toString(16).padStart(2, "0")).join("")}.${key}`;
  }

  private all(): Record<string, number> {
    try {
      return JSON.parse((Zotero.Prefs.get(this.pref) as string) || "{}");
    } catch {
      return {};
    }
  }

  get(path: string): number {
    return Number(this.all()[path]) || 0;
  }

  raise(path: string, sequence: number): void {
    const all = this.all();
    if (sequence <= (Number(all[path]) || 0)) return;
    Zotero.Prefs.set(this.pref, JSON.stringify({ ...all, [path]: sequence }));
  }

  /** Only by an explicit click: the user accepts what the cloud holds now. */
  forget(): void {
    Zotero.Prefs.clear(this.pref);
  }
}
