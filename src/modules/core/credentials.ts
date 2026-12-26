import { transferMonitor } from "./transfer-monitor";
import { log } from "../utils/logger";
import { AuthRequiredError, errorMessage } from "../utils/transfer";

/**
 * Secrets live in Zotero's password manager, on every Zotero version. They are
 * never written to a preference. Which of the login manager calls exist differs
 * between versions, and `typeof` does not tell, so each one is called and caught.
 */

const ORIGIN = "chrome://zotcloud";
const NOTICE = "credentials";
const LOCKED_NOTICE = "credentials-locked";
const REMOVAL_NOTICE = "credentials-removal";
const UNPROTECTED_NOTICE = "credentials-unprotected";
const UNWRITTEN_NOTICE = "credentials-unwritten";
/** Zotero writes logins.json about 1.5 s after a change. */
const WRITE_WAIT = 3000;
const WRITE_STEP = 100;
/** Names (not values) of secrets still to be deleted from the password manager. */
const PENDING_PREF = "extensions.zotcloud.pendingRemovals";
/** Sent by Zotero when the primary password has just been entered. */
const UNLOCKED_TOPIC = "passwordmgr-crypto-login";

/** Not the same as "no secret saved": the caller must not conclude anything. */
export class SecretsLockedError extends AuthRequiredError {
  constructor() {
    super("ZotCloud");
    this.name = "SecretsLockedError";
    this.message = "Zotero's password store is locked. ZotCloud carries on once it is unlocked.";
  }
}

/** What stopped a connection. A locked store stops them all, and one notice about it is enough. */
export function connectionNotice(key: string, err: unknown): void {
  if (err instanceof SecretsLockedError) transferMonitor.clearNotice(`sync:${key}`);
  else transferMonitor.notice(`sync:${key}`, `${key}: ${errorMessage(err)}`);
}

export const SECRETS = {
  webdav: "ZotCloud WebDAV",
  pcloudWebdav: "ZotCloud WebDAV pcloud-webdav",
  gdriveClientSecret: "ZotCloud gdrive clientSecret",
  pcloudClientSecret: "ZotCloud pcloud clientSecret",
};

/** Preferences in which earlier versions left secrets in clear text. */
const LEGACY_PREFS: Record<string, string> = {
  [SECRETS.webdav]: "extensions.zotcloud.webdav._password",
  [SECRETS.gdriveClientSecret]: "extensions.zotcloud.gdrive.clientSecret",
  [SECRETS.pcloudClientSecret]: "extensions.zotcloud.pcloud.clientSecret",
  "ZotCloud GoogleDrive": "extensions.zotcloud.googledrive._token",
  "ZotCloud Dropbox": "extensions.zotcloud.dropbox._token",
  "ZotCloud pCloud": "extensions.zotcloud.pcloud._token",
};

/** What a secret belongs to, recorded in a preference once it is really stored. */
export interface Binding {
  pref: string;
  origin: string;
}

type Unsaved = { value: string; username: string; bind?: Binding };

/** Values the password manager refused: kept until it takes them. */
const memory = new Map<string, Unsaved>();

let queue: Promise<unknown> = Promise.resolve();

/** One password manager operation at a time, in the order they were asked. */
function inOrder<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job, job);
  queue = result.catch(() => {});
  return result;
}

const isLocked = () => (Services as any).logins?.isLoggedIn === false;

function manager(): any {
  const logins = (Services as any).logins;
  // With a locked primary password any call would open the unlock dialog.
  if (logins.isLoggedIn === false) throw new Error("the password store is locked");
  return logins;
}

async function call(asyncName: string, syncName: string, ...args: any[]): Promise<any> {
  const logins = manager();
  try {
    return await logins[asyncName](...args);
  } catch {
    return logins[syncName](...args);
  }
}

/** Logins of any origin, e.g. Zotero's own WebDAV password for "Import from Zotero". */
export async function searchLogins(origin: string, httpRealm: string | null): Promise<any[]> {
  const logins = manager();
  try {
    return [...(await logins.searchLoginsAsync({ origin, httpRealm }))];
  } catch {
    return [...logins.findLogins(origin, null, httpRealm)];
  }
}

function loginInfo(name: string, username: string, value: string): any {
  const info = (Components.classes as any)["@mozilla.org/login-manager/loginInfo;1"]
    .createInstance((Components.interfaces as any).nsILoginInfo);
  info.init(ORIGIN, null, name, username, value, "", "");
  return info;
}

/** Write and read back; throws unless the stored value is exactly this one. */
async function write(name: string, value: string, username: string): Promise<any> {
  const [first, ...others] = await searchLogins(ORIGIN, name);
  for (const login of others) await call("removeLoginAsync", "removeLogin", login);
  if (!first) {
    await call("addLoginAsync", "addLogin", loginInfo(name, username, value));
  } else if (first.password !== value || first.username !== username) {
    // Changed in place, so a failure leaves the old value instead of nothing.
    await call("modifyLoginAsync", "modifyLogin", first, loginInfo(name, username, value));
  }
  const stored = await searchLogins(ORIGIN, name);
  if (stored.length !== 1 || stored[0].password !== value) {
    throw new Error("the stored value does not match");
  }
  return stored[0];
}

function legacyValue(name: string): string {
  const pref = LEGACY_PREFS[name];
  return pref ? String(Zotero.Prefs.get(pref) || "") : "";
}

/** Ask for prefs.js to be written now, so a removed clear-text value leaves the disk. */
export function flushPrefs(): void {
  try {
    (Services as any).prefs.savePrefFile(null);
  } catch { /* Zotero writes it on its own later */ }
}

function clearLegacy(name: string): void {
  if (!legacyValue(name)) return;
  Zotero.Prefs.clear(LEGACY_PREFS[name]);
  flushPrefs();
}

/** There was no logins.json after a full wait: do not wait for it again. */
let noLoginsFile = false;

/**
 * Is this login in logins.json yet? The login manager answers from memory long
 * before it writes, and prefs.js can reach the disk first. False after a few
 * seconds, also for a storage that does not use that file: then nothing that
 * depends on it is removed.
 */
async function onDisk(login: any): Promise<boolean> {
  let path: string, guid: string, changed: number;
  try {
    const meta = login.QueryInterface
      ? login.QueryInterface((Components.interfaces as any).nsILoginMetaInfo)
      : login;
    ({ guid, timePasswordChanged: changed } = meta);
    path = PathUtils.join(PathUtils.profileDir, "logins.json");
  } catch {
    return false;
  }
  for (let waited = 0; ; waited += WRITE_STEP) {
    let exists = false;
    try {
      const file: any = await IOUtils.readJSON(path);
      exists = true;
      // Not older than ours: a changed password keeps its guid.
      if (file.logins.some((l: any) => l.guid === guid && l.timePasswordChanged >= changed)) {
        noLoginsFile = false;
        return true;
      }
    } catch { /* not written yet */ }
    if (waited >= WRITE_WAIT || (noLoginsFile && !exists)) {
      noLoginsFile = !exists;
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, WRITE_STEP));
  }
}

/** The newest write or removal of each name: an older one decides nothing. */
const latest = new Map<string, number>();
const touched = (name: string) => {
  const n = (latest.get(name) || 0) + 1;
  latest.set(name, n);
  return n;
};
const confirming = new Set<Promise<boolean>>();
const unwritten = new Set<string>();

/**
 * Waits, without holding up other secrets, until the login is on disk, and only
 * then removes the clear-text copy. Otherwise it stays for the next occasion.
 */
function confirmWritten(name: string, login: any): Promise<boolean> {
  const mine = touched(name);
  const job = onDisk(login).then(written => inOrder(async () => {
    if (latest.get(name) !== mine) return written;
    if (!written) return false;
    clearLegacy(name);
    unwritten.delete(name);
    if (!unwritten.size) transferMonitor.clearNotice(UNWRITTEN_NOTICE);
    if (!clearTextLeft()) transferMonitor.clearNotice(UNPROTECTED_NOTICE);
    return true;
  }));
  confirming.add(job);
  void job.finally(() => confirming.delete(job));
  return job;
}

/** Is the stored login of this name safely on disk? */
export async function isWritten(name: string): Promise<boolean> {
  const found = await inOrder(async () => {
    const [login] = await searchLogins(ORIGIN, name);
    return { done: login ? confirmWritten(name, login) : null };
  }).catch(() => null);
  return found?.done ?? false;
}

/** Never pass the error object on: its text could quote the secret. */
function report(what: string, err: unknown): void {
  log(`Password manager: ${what} (${(err as Error)?.name || "error"})`);
  if (isLocked()) {
    transferMonitor.notice(
      LOCKED_NOTICE,
      "Zotero's password store is locked. To sync, unlock it: Tools > ZotCloud - Sync Now.",
    );
  } else {
    transferMonitor.notice(
      NOTICE,
      "Zotero's password manager is not available. New passwords and sign-ins are kept only until Zotero closes.",
    );
  }
  watchForUnlock();
}

/** The password manager answered. */
function reached(): void {
  transferMonitor.clearNotice(LOCKED_NOTICE);
  if (memory.size === 0) transferMonitor.clearNotice(NOTICE);
}

let observer: { observe: () => void } | null = null;

function watchForUnlock(): void {
  if (observer) return;
  observer = { observe: () => void settleSecrets() };
  try {
    (Services as any).obs.addObserver(observer, UNLOCKED_TOPIC);
  } catch { /* the next access settles it */ }
}

export function disposeCredentials(): void {
  if (!observer) return;
  try {
    (Services as any).obs.removeObserver(observer, UNLOCKED_TOPIC);
  } catch { /* never added */ }
  observer = null;
}

function pending(): string[] {
  try {
    return JSON.parse(String(Zotero.Prefs.get(PENDING_PREF) || "[]"));
  } catch {
    return [];
  }
}

function setPending(name: string, wanted: boolean): void {
  const names = pending().filter(n => n !== name);
  if (wanted) names.push(name);
  if (names.length) {
    Zotero.Prefs.set(PENDING_PREF, JSON.stringify(names));
  } else {
    Zotero.Prefs.clear(PENDING_PREF);
    transferMonitor.clearNotice(REMOVAL_NOTICE);
  }
}

/** Is a disconnected sign-in still waiting to be deleted? */
export function removalPending(): boolean {
  return pending().length > 0;
}

/** `done` settles once the new value is on disk. */
async function store(name: string, entry: Unsaved): Promise<{ done: Promise<boolean> }> {
  const login = await write(name, entry.value, entry.username);
  memory.delete(name);
  // A replaced password is worth nothing, and must not come back over the new
  // one. Tokens are told apart by their expiry.
  if (!LEGACY_PREFS[name]?.endsWith("_token") && legacyValue(name) !== entry.value) clearLegacy(name);
  setPending(name, false);
  if (entry.bind) Zotero.Prefs.set(entry.bind.pref, entry.bind.origin);
  reached();
  return { done: confirmWritten(name, login) };
}

async function removeStored(name: string): Promise<void> {
  for (const login of await searchLogins(ORIGIN, name)) {
    await call("removeLoginAsync", "removeLogin", login);
  }
  touched(name);
  unwritten.delete(name);
  setPending(name, false);
  reached();
}

/**
 * The preference copy is newer than a stored login: old versions wrote it
 * whenever the password manager refused. For tokens the expiry decides.
 */
function newer(legacy: string, stored: string | undefined): string {
  if (!stored) return legacy;
  try {
    if (JSON.parse(stored).expiresAt > JSON.parse(legacy).expiresAt) return stored;
  } catch { /* not a token */ }
  return legacy;
}

/** `failed`: nothing could be read, so a null value does not mean "none saved". */
export function readSecret(name: string): Promise<{ value: string | null; failed: boolean }> {
  return inOrder(async () => {
    const kept = memory.get(name);
    if (kept) {
      if (!isLocked()) await store(name, kept).catch(err => report(`cannot save ${name}`, err));
      return { value: kept.value, failed: false };
    }
    // Disconnected: never used again, deleted as soon as that is possible.
    if (pending().includes(name)) {
      await removeStored(name).catch(err => report(`cannot remove ${name}`, err));
      return { value: null, failed: false };
    }
    const legacy = legacyValue(name);
    try {
      const login = (await searchLogins(ORIGIN, name))[0];
      reached();
      if (!legacy) return { value: login?.password || null, failed: false };
      // One-time migration: the preference is cleared only once the login is on disk.
      const value = newer(legacy, login?.password);
      void confirmWritten(name, await write(name, value, login?.username || defaultUsername(name)));
      return { value, failed: false };
    } catch (err) {
      if (legacy && isLocked()) tellUnprotected();
      else report(`cannot read or migrate ${name}`, err);
      return { value: legacy || null, failed: !legacy };
    }
  });
}

/** Null if none is saved; throws while the store is locked and hides the answer. */
export async function getSecret(name: string): Promise<string | null> {
  const { value, failed } = await readSecret(name);
  if (failed && isLocked()) throw new SecretsLockedError();
  return value;
}

/** The origin recorded for a value that only memory holds. */
export function unsavedOrigin(name: string): string | undefined {
  return memory.get(name)?.bind?.origin;
}

function defaultUsername(name: string): string {
  if (name === SECRETS.webdav) {
    return String(Zotero.Prefs.get("extensions.zotcloud.webdav.username") || "");
  }
  return "oauth";
}

/**
 * Resolves true once the value is on disk. False if it could only be kept in
 * memory, or Zotero has not written it yet.
 */
export async function setSecret(name: string, value: string, username = "oauth", bind?: Binding): Promise<boolean> {
  if (!value) return removeSecret(name);
  const saved = await inOrder(async () => {
    const entry = { value, username, bind };
    try {
      return await store(name, entry);
    } catch (err) {
      memory.set(name, entry);
      report(`cannot save ${name}`, err);
      return null;
    }
  });
  if (!saved) return false;
  const mine = latest.get(name);
  if (await saved.done) return true;
  if (latest.get(name) === mine) {
    unwritten.add(name);
    transferMonitor.notice(
      UNWRITTEN_NOTICE,
      "Zotero has not written a new password or sign-in to disk yet. If Zotero closes unexpectedly, sign in again.",
    );
  }
  return false;
}

/**
 * Removes every copy, including the ones earlier versions left in preferences.
 * Returns false if the stored login can only be deleted later.
 */
export function removeSecret(name: string): Promise<boolean> {
  return inOrder(async () => {
    memory.delete(name);
    clearLegacy(name);
    try {
      await removeStored(name);
      return true;
    } catch (err) {
      setPending(name, true);
      report(`cannot remove ${name}`, err);
      transferMonitor.notice(
        REMOVAL_NOTICE,
        "Disconnected, but a saved sign-in is still in Zotero's password store, which cannot be opened now. " +
        "ZotCloud will not use it and removes it as soon as the store is unlocked.",
      );
      return false;
    }
  });
}

/** Is this value only in memory, the password manager not having taken it? */
export function isUnsaved(name: string): boolean {
  return memory.has(name);
}

/** Save what memory holds and delete what waits to be deleted, if possible now. */
export async function settleSecrets(): Promise<void> {
  for (const name of [...memory.keys(), ...pending()]) await readSecret(name);
  if (!isLocked()) transferMonitor.clearNotice(LOCKED_NOTICE);
  await upgradeSecrets();
  // The user unlocked, or Zotero is starting: finish before going on.
  await Promise.all(confirming);
}

/**
 * The ways to make Gecko ask for the primary password whatever is stored; a
 * login search asks nothing when there is no login to decrypt. Each returns the
 * call that asks, or throws if this version of Zotero does not have it.
 */
const PASSWORD_DIALOGS: Array<() => () => void> = [
  // Zotero 7-10 (Gecko 115 and 140)
  () => {
    const token = (Components.classes as any)["@mozilla.org/security/pk11tokendb;1"]
      .getService((Components.interfaces as any).nsIPK11TokenDB).getInternalKeyToken();
    return () => token.login(false);
  },
  // Zotero 11 (Gecko 153)
  () => {
    const token = (Components.classes as any)["@mozilla.org/security/internalkeytoken;1"]
      .createInstance((Components.interfaces as any).nsIPKCS11Token);
    return () => token.login();
  },
  // Any version: encrypting anything needs the key
  () => {
    const ring = (Components.classes as any)["@mozilla.org/security/sdr;1"]
      .getService((Components.interfaces as any).nsISecretDecoderRing);
    return () => ring.encryptString("ZotCloud");
  },
];

let asking = false;

export type Unlock = "open" | "cancelled" | "unavailable";

export const STILL_LOCKED =
  "Zotero's password store is still locked, so nothing was saved or changed. Try again to be asked for the password.";

/**
 * Asks for the primary password, once, if the store is locked. Only for
 * something the user has just clicked: background work must never take the
 * focus. "unavailable" means this Zotero offers no way to ask.
 */
export async function unlockStore(): Promise<Unlock> {
  if (!isLocked()) return "open";
  // A second click while the dialog is up must not stack another one.
  if (asking || (Services as any).logins.uiBusy) return "cancelled";
  let ask: (() => void) | undefined;
  for (const dialog of PASSWORD_DIALOGS) {
    try {
      ask = dialog();
      break;
    } catch { /* not in this version */ }
  }
  if (!ask) return "unavailable";
  asking = true;
  try {
    ask();
  } catch { /* cancelled */ } finally {
    asking = false;
  }
  if (isLocked()) {
    transferMonitor.notice(
      LOCKED_NOTICE,
      "Zotero's password store is still locked. Choose Tools > ZotCloud - Sync Now to be asked again.",
    );
    return "cancelled";
  }
  await settleSecrets();
  return "open";
}

/** Move every secret still in a preference to the password manager. */
export async function migrateSecrets(): Promise<void> {
  for (const name of Object.keys(LEGACY_PREFS)) {
    if (legacyValue(name)) await readSecret(name);
  }
}

/** The part of the upgrade that only a provider knows about. */
interface ProviderUpgrade {
  /** Does one of its own settings still hold a secret in clear text? */
  clearText(): boolean;
  run(): Promise<unknown>;
}

let providerUpgrade: ProviderUpgrade = { clearText: () => false, run: async () => {} };

export function setProviderUpgrade(upgrade: ProviderUpgrade): void {
  providerUpgrade = upgrade;
}

const clearTextLeft = () =>
  providerUpgrade.clearText() || Object.keys(LEGACY_PREFS).some(name => !!legacyValue(name));

let told = false;

/** Once: the user may dismiss it, and it must not come back at every sync. */
function tellUnprotected(): void {
  watchForUnlock();
  if (told) return;
  told = true;
  transferMonitor.notice(
    UNPROTECTED_NOTICE,
    "Zotero's password store is locked, so passwords and sign-ins saved by an earlier version are still " +
    "unprotected in its settings file. Unlock it (Tools > ZotCloud - Sync Now) to move them.",
  );
}

let moving: Promise<void> | null = null;

async function move(): Promise<void> {
  await providerUpgrade.run();
  await migrateSecrets();
  if (!clearTextLeft()) transferMonitor.clearNotice(UNPROTECTED_NOTICE);
}

/**
 * Finishes the upgrade from versions that kept secrets in preferences, if the
 * store can be used now. A primary password locks it at every start, so this is
 * called again after any unlock and before secrets are used. Never prompts, and
 * doing it twice, or only half, is harmless.
 */
export async function upgradeSecrets(): Promise<void> {
  try {
    if (isLocked()) {
      if (clearTextLeft()) tellUnprotected();
      return;
    }
    moving ??= move().finally(() => { moving = null; });
    await moving;
  } catch (err) {
    log(`Could not move the saved sign-ins (${(err as Error)?.name || "error"})`);
  }
}
