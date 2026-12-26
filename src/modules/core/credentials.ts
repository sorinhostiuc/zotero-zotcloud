import { transferMonitor } from "./transfer-monitor";
import { log } from "../utils/logger";

/**
 * Secrets live in Zotero's password manager, on every Zotero version. They are
 * never written to a preference. Which of the login manager calls exist differs
 * between versions, and `typeof` does not tell, so each one is called and caught.
 */

const ORIGIN = "chrome://zotcloud";
const NOTICE = "credentials";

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

/** Values the password manager refused: kept for this session only. */
const memory = new Map<string, string>();

let queue: Promise<unknown> = Promise.resolve();

/** One password manager operation at a time, in the order they were asked. */
function inOrder<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job, job);
  queue = result.catch(() => {});
  return result;
}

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
async function write(name: string, value: string, username: string): Promise<void> {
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
}

function legacyValue(name: string): string {
  const pref = LEGACY_PREFS[name];
  return pref ? String(Zotero.Prefs.get(pref) || "") : "";
}

function clearLegacy(name: string): void {
  if (LEGACY_PREFS[name]) Zotero.Prefs.clear(LEGACY_PREFS[name]);
}

/** Never pass the error object on: its text could quote the secret. */
function report(what: string, err: unknown): void {
  log(`Password manager: ${what} (${(err as Error)?.name || "error"})`);
  transferMonitor.notice(
    NOTICE,
    "Zotero's password manager is not available. New passwords and sign-ins are kept only until Zotero closes.",
  );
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

export function getSecret(name: string): Promise<string | null> {
  return inOrder(async () => {
    const kept = memory.get(name);
    if (kept !== undefined) return kept;
    const legacy = legacyValue(name);
    try {
      const login = (await searchLogins(ORIGIN, name))[0];
      if (!legacy) return login?.password || null;
      // One-time migration: the preference is cleared only after a verified write.
      const value = newer(legacy, login?.password);
      await write(name, value, login?.username || defaultUsername(name));
      clearLegacy(name);
      return value;
    } catch (err) {
      report(`cannot read or migrate ${name}`, err);
      return legacy || null;
    }
  });
}

function defaultUsername(name: string): string {
  if (name === SECRETS.webdav) {
    return String(Zotero.Prefs.get("extensions.zotcloud.webdav.username") || "");
  }
  return "oauth";
}

/** Returns false if the value could only be kept in memory. */
export function setSecret(name: string, value: string, username = "oauth"): Promise<boolean> {
  if (!value) return removeSecret(name);
  return inOrder(async () => {
    try {
      await write(name, value, username);
    } catch (err) {
      memory.set(name, value);
      report(`cannot save ${name}`, err);
      return false;
    }
    memory.delete(name);
    clearLegacy(name);
    return true;
  });
}

/** Removes every copy, including the ones earlier versions left in preferences. */
export function removeSecret(name: string): Promise<boolean> {
  return inOrder(async () => {
    memory.delete(name);
    clearLegacy(name);
    try {
      for (const login of await searchLogins(ORIGIN, name)) {
        await call("removeLoginAsync", "removeLogin", login);
      }
      return true;
    } catch (err) {
      report(`cannot remove ${name}`, err);
      return false;
    }
  });
}

/** Move every secret still in a preference to the password manager. */
export async function migrateSecrets(): Promise<void> {
  for (const name of Object.keys(LEGACY_PREFS)) {
    if (legacyValue(name)) await getSecret(name);
  }
}
