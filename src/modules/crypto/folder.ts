/**
 * Which cloud folders are encrypted, and the steps the user takes to connect
 * one. What this computer remembers decides, never the server: a folder known
 * to be encrypted stays so even if its header disappears.
 */
import { getSecret, removeSecret, setSecret } from "../core/credentials";
import type { CloudProvider } from "../providers/provider";
import { ConflictError } from "../utils/errors";
import { cleanRemotePath, normalizeCloudFolder } from "../utils/remote-path";
import { isNotFoundError } from "../utils/transfer";
import { generateUUID } from "../utils/uuid";
import { EncryptionError, PassphraseError } from "./errors";
import { createHeader, FolderKeys, HEADER_NAME, looksSealed, openHeader, openName, passphraseProblem } from "./format";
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

/** The folder as records name it: without spaces around it and without a slash at the end; "" is the root. */
export const plainName = (folder: string) => cleanRemotePath(folder.trim()).replace(/^\/$/, "");

/** Was this decided for exactly this folder of this connection? */
export function decidedFor(record: FolderRecord | null, folder: string): boolean {
  return !!record && record.state !== "closed" && record.folder === plainName(folder);
}

/**
 * The earlier option promised encryption and did nothing. Has the user decided
 * since, about this very folder? A decision about another one, such as the new
 * encrypted folder being connected, changes nothing here.
 */
export function awaitsDecision(key: string, folder: string): boolean {
  const record = folderRecord(key);
  return record?.state !== "closed" && !decidedFor(record, folder) && !!Zotero.Prefs.get(LEGACY_OPTION);
}

/** Put back what was decided before a connection that could not be completed. */
export async function rememberFolder(key: string): Promise<() => Promise<void>> {
  const record = Zotero.Prefs.get(PREFIX + key) as string | undefined;
  const passphrase = await getSecret(passphraseName(key));
  return async () => {
    if (record) Zotero.Prefs.set(PREFIX + key, record); else Zotero.Prefs.clear(PREFIX + key);
    if (passphrase) await setSecret(passphraseName(key), passphrase, "encryption");
    else await removeSecret(passphraseName(key));
  };
}

/** First choice for such a folder: go on without encryption, by an explicit click. */
export function continueUnencrypted(key: string, folder: string): void {
  const record = folderRecord(key);
  if (record?.state === "encrypted" && decidedFor(record, folder)) throw new EncryptionError(say("zotcloud-enc-closed"));
  // Also the root of the storage, which can no longer be chosen but may be in use.
  saveRecord(key, { state: "plain", folder: plainName(folder) });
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
    return (await inner.list(folder || "/")).map(f => f.name);
  } catch (err) {
    if (isNotFoundError(err)) return [];
    throw err;
  }
}

/**
 * Without its header an encrypted folder must not pass for an ordinary one:
 * the server alone decides whether the header is there.
 */
function refuseSealed(names: string[]): void {
  const name = names.find(looksSealed);
  if (name) throw new EncryptionError(say("zotcloud-enc-header-hidden", { name }));
}

/** What is at this place now, to show the right questions. Throws if anything is not certain. */
export async function inspectFolder(inner: CloudProvider, cloudFolder: string): Promise<FolderKind> {
  const folder = normalizeCloudFolder(cloudFolder);
  if (await readHeader(inner, folder) !== null) return "encrypted";
  const names = await namesIn(inner, folder);
  refuseSealed(names);
  return names.some(name => !CLAIM.test(name)) ? "data" : "empty";
}

export async function usePlainFolder(inner: CloudProvider, key: string, cloudFolder: string): Promise<void> {
  const folder = normalizeCloudFolder(cloudFolder);
  if (await readHeader(inner, folder) !== null) throw new EncryptionError(say("zotcloud-enc-folder-is-encrypted"));
  const names = await namesIn(inner, folder);
  refuseSealed(names);
  if (names.some(name => CLAIM.test(name))) throw new EncryptionError(say("zotcloud-enc-being-created"));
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

/** Left in the folder while a device creates the header. See claim(). */
const CLAIM = /^encryption-claim-[0-9a-f-]+\.json$/;
const CLAIM_ATTEMPTS = 3;
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Make sure that no other device is creating the header at the same time, also
 * on a server that ignores "only if absent". Each device first leaves a file of
 * its own, then looks: of two devices at least one sees the file of the other,
 * and whoever sees one steps back. Returns the path of the claim, or null if
 * the folder has a header by now.
 */
async function claim(inner: CloudProvider, folder: string, settleMs: number): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    const name = `encryption-claim-${generateUUID()}.json`;
    await inner.upload(`${folder}/${name}`, "{}");
    // Listings may lag behind on services without conditional writes.
    if (!inner.atomicVersions) await wait(settleMs);
    const others = (await namesIn(inner, folder)).filter(other => other !== name);
    if (!others.length && await readHeader(inner, folder) === null) return `${folder}/${name}`;
    await inner.delete(`${folder}/${name}`); // nothing was written on the strength of it
    if (others.includes(HEADER_NAME) || await readHeader(inner, folder) !== null) return null;
    refuseSealed(others);
    if (others.some(other => !CLAIM.test(other))) throw new EncryptionError(say("zotcloud-enc-folder-not-empty"));
    if (attempt >= CLAIM_ATTEMPTS) throw new EncryptionError(say("zotcloud-enc-being-created"));
    await wait(settleMs * (0.5 + Math.random()));
    if (await readHeader(inner, folder) !== null) return null;
  }
}

/**
 * Make a new encrypted folder. Refused if anything is there already: what is
 * stored unencrypted is never converted, moved or removed. A header that is
 * there is never replaced or deleted; if in doubt, files stay behind.
 */
export async function createEncryptedFolder(
  inner: CloudProvider, key: string, cloudFolder: string, passphrase: string, again: string,
  { settleMs = 2000 } = {},
): Promise<boolean> {
  const folder = normalizeCloudFolder(cloudFolder);
  const problem = passphraseProblem(passphrase, again);
  if (problem) throw new EncryptionError(say(problem));
  const before = await namesIn(inner, folder);
  refuseSealed(before.includes(HEADER_NAME) ? [] : before);
  if (before.some(name => !CLAIM.test(name))) throw new EncryptionError(say("zotcloud-enc-folder-not-empty"));

  await inner.mkdir(folder);
  const { text, keys } = await createHeader(passphrase);
  const claimed = await claim(inner, folder, settleMs);
  if (claimed) {
    try {
      await inner.writeVersioned(`${folder}/${HEADER_NAME}`, text, null); // create only
    } catch (err) {
      // After any other error the header may still arrive: the claim stays and warns others.
      if (!(err instanceof ConflictError)) throw err;
    }
    if (!inner.atomicVersions) await wait(settleMs);
  }
  const stored = await readHeader(inner, folder);
  if (stored === null) throw new EncryptionError(say("zotcloud-enc-header-missing"));
  if (claimed) await inner.delete(claimed);
  if (stored !== text) {
    if (!await openHeader(stored, passphrase)) throw new PassphraseError(say("zotcloud-enc-created-elsewhere"));
    return adopt(key, folder, stored, passphrase);
  }
  await refuseIfOthersArrived(inner, folder, keys);
  return adopt(key, folder, text, passphrase);
}

/** Something was written there while the header was. Nothing is deleted, the header included. */
async function refuseIfOthersArrived(inner: CloudProvider, folder: string, keys: FolderKeys): Promise<void> {
  const others = (await namesIn(inner, folder)).filter(name => name !== HEADER_NAME && !CLAIM.test(name));
  const opened = await Promise.all(others.map(name => openName(keys, "", name)));
  // Another device already works in it with this header; the rest is ignored.
  if (!others.length || opened.some(name => name !== null)) return;
  throw new EncryptionError(say(others.some(looksSealed) ? "zotcloud-enc-created-elsewhere" : "zotcloud-enc-plain-arrived"));
}

/** Claims are ours, not something foreign. */
export const isOwnFile = (name: string) => name === HEADER_NAME || CLAIM.test(name);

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
    refuseSealed(await namesIn(inner, folder));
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

  /** Only by an explicit click: the user accepts this version of this file. */
  accept(path: string, sequence: number): void {
    Zotero.Prefs.set(this.pref, JSON.stringify({ ...this.all(), [path]: sequence }));
  }
}
