import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  freshProfile, logins, observers, P, prefs, secretPrefs, token, useLogins,
} from "./credential-helpers";

beforeEach(freshProfile);
afterEach(() => vi.unstubAllGlobals());

const credentials = () => import("../../src/modules/core/credentials");
const webdav = () => import("../../src/modules/providers/webdav");
const oauth = () => import("../../src/modules/providers/oauth-helper");
const notices = async () =>
  (await import("../../src/modules/core/transfer-monitor")).transferMonitor.getState().notices.map(n => n.text);

/** Every request with the server it went to and the login it carried. */
function network() {
  const sent: Array<{ url: string; login: string }> = [];
  (globalThis as any).Zotero.HTTP = {
    request: async (_m: string, url: string, options: any) => {
      sent.push({ url, login: atob(options.headers.Authorization.replace("Basic ", "")) });
      return { status: 207, responseText: "<multistatus xmlns='DAV:'/>", getResponseHeader: () => null };
    },
  };
  return sent;
}

async function connect(key: string, url: string, user: string, password: string) {
  const { WebDAVProvider } = await webdav();
  const provider = new WebDAVProvider(key);
  provider.configure(url, user, password);
  await provider.persist();
  return provider;
}

async function restored(key: string) {
  const { WebDAVProvider } = await webdav();
  return new WebDAVProvider(key);
}

/** Restart Zotero: memory is gone, prefs and saved logins stay. */
async function restart() {
  vi.resetModules();
  logins.broken = false;
  const { prepareCredentials } = await webdav();
  await prepareCredentials();
}

function oldProfile(...keys: string[]) {
  prefs.set(P + "providers", JSON.stringify(keys.map(key => ({ key }))));
  prefs.set(P + "webdav.url", "https://pcloud.example");
  prefs.set(P + "webdav.username", "pc");
  prefs.set(P + "webdav._password", "SECRET-pc");
}

describe("locked password store (C-01)", () => {
  it("sends nothing while locked, never prompts, and recovers after the unlock", async () => {
    await connect("webdav", "https://nas.example", "nas", "SECRET-nas");
    await restart();
    const sent = network();
    logins.isLoggedIn = false;
    const provider = await restored("webdav");
    await expect(provider.authenticate()).rejects.toThrow(/locked/);
    await expect(provider.list("/ZotCloud")).rejects.toThrow(/locked/);
    await expect(provider.download("/x")).rejects.toThrow(/locked/);
    expect(sent).toEqual([]);
    expect(logins.prompts).toBe(0);
    expect(await notices()).toEqual([expect.stringMatching(/locked/)]);

    logins.isLoggedIn = true;
    await provider.list("/ZotCloud");
    expect(sent.at(-1)!.login).toBe("nas:SECRET-nas");
    expect(await notices()).toEqual([]);
  });

  it("is not the same as no saved sign-in", async () => {
    const { storeTokens, loadTokens } = await oauth();
    await storeTokens("Dropbox", token("one"));
    logins.isLoggedIn = false;
    await expect(loadTokens("Dropbox")).rejects.toThrow(/locked/);
    logins.isLoggedIn = true;
    expect((await loadTokens("Dropbox"))?.accessToken).toBe("access-one");
    expect(await loadTokens("pCloud")).toBeNull();
  });

  it("saves what was held in memory once unlocked", async () => {
    const { storeTokens } = await oauth();
    logins.isLoggedIn = false;
    await storeTokens("Dropbox", token("later"));
    expect(logins.prompts).toBe(0);
    logins.isLoggedIn = true;
    observers.get("passwordmgr-crypto-login").observe();
    await vi.waitFor(() => expect(logins.all()).toHaveLength(1));
    expect(secretPrefs()).toEqual([]);
  });

});

describe.each([7, 10, 11] as const)("locked and empty store on Zotero %i (C-09)", (version) => {
  beforeEach(() => {
    useLogins(version);
    logins.isLoggedIn = false;
  });

  it("asks once on a user action although nothing is stored", async () => {
    const { unlockStore } = await credentials();
    expect(await unlockStore()).toBe("open");
    expect(logins.dialogs).toBe(1);
    expect(logins.isLoggedIn).toBe(true);
    expect(await unlockStore()).toBe("open");
    expect(logins.dialogs).toBe(1);
  });

  it("saves a connection made in that state, across a restart", async () => {
    await (await credentials()).unlockStore();
    await connect("webdav", "https://nas.example", "nas", "SECRET-nas");
    await restart();
    logins.isLoggedIn = false;
    const sent = network();
    await expect((await restored("webdav")).list("/")).rejects.toThrow(/locked/);
    await (await credentials()).unlockStore();
    await (await restored("webdav")).list("/");
    expect(sent).toEqual([{ url: "https://nas.example/", login: "nas:SECRET-nas" }]);
  });

  it("keeps everything when the dialog is cancelled, and asks again next time", async () => {
    const { storeTokens, removeTokens } = await oauth();
    const { unlockStore } = await credentials();
    await storeTokens("Dropbox", token("held"));
    logins.answer = "cancel";
    expect(await unlockStore()).toBe("cancelled");
    expect(logins.dialogs).toBe(1);
    expect(await notices()).toContainEqual(expect.stringMatching(/still locked/));
    logins.answer = "accept";
    expect(await unlockStore()).toBe("open");
    expect(logins.dialogs).toBe(2);
    expect(logins.all()).toHaveLength(1); // what memory held is now saved
    await removeTokens("Dropbox");
  });

  it("never asks from background work", async () => {
    const { storeTokens, loadTokens, removeTokens } = await oauth();
    const { settleSecrets } = await credentials();
    await storeTokens("Dropbox", token("x"));
    await loadTokens("Dropbox");
    await removeTokens("Dropbox");
    await settleSecrets();
    await restart();
    await expect((await restored("webdav")).authenticate()).rejects.toThrow();
    expect(logins.dialogs).toBe(0);
    expect(logins.prompts).toBe(0);
  });
});

describe("asking for the primary password (C-09)", () => {
  beforeEach(() => { logins.isLoggedIn = false; });

  it("falls back to the secret decoder ring without a token API", async () => {
    const classes = (globalThis as any).Components.classes;
    delete classes["@mozilla.org/security/pk11tokendb;1"];
    classes["@mozilla.org/security/sdr;1"] = { getService: () => ({ encryptString: () => logins.ask() }) };
    expect(await (await credentials()).unlockStore()).toBe("open");
    expect(logins.dialogs).toBe(1);
  });

  it("says so when there is no way to ask", async () => {
    delete (globalThis as any).Components.classes["@mozilla.org/security/pk11tokendb;1"];
    expect(await (await credentials()).unlockStore()).toBe("unavailable");
  });

  it("treats a dialog that closes without an error as cancelled", async () => {
    logins.ask = () => {};
    expect(await (await credentials()).unlockStore()).toBe("cancelled");
  });

  it("does not stack a second dialog", async () => {
    const { unlockStore } = await credentials();
    let second: Promise<string> | undefined;
    const ask = logins.ask;
    logins.ask = () => { second ??= unlockStore(); ask(); };
    await unlockStore();
    await second;
    expect(logins.dialogs).toBe(1);
  });
});

describe("a password goes to its own server only (C-02)", () => {
  it("refuses to reconnect webdav while pcloud-webdav cannot get its own copy", async () => {
    oldProfile("webdav", "pcloud-webdav");
    logins.isLoggedIn = false;
    prefs.delete(P + "webdav._password");
    await expect(connect("webdav", "https://nas.example", "nasuser", "SECRET-nas")).rejects.toThrow(/Unlock/);
    expect(prefs.get(P + "webdav.url")).toBe("https://pcloud.example");
  });

  it("does not send the stored old password to the new server after a failed save", async () => {
    await connect("webdav", "https://pcloud.example", "pc", "SECRET-pc");
    logins.broken = true;
    await connect("webdav", "https://nas.example", "nasuser", "SECRET-nas");
    const sent = network();
    await (await restored("webdav")).list("/");
    expect(sent.at(-1)!.login).toBe("nasuser:SECRET-nas"); // this session: from memory

    await restart();
    sent.length = 0;
    await expect((await restored("webdav")).list("/")).rejects.toThrow(/no saved password/);
    expect(sent).toEqual([]);
    expect(await notices()).toContainEqual(expect.stringMatching(/another server/));
  });

  it("protects a profile that never recorded the server", async () => {
    await connect("webdav", "https://pcloud.example", "pc", "SECRET-pc");
    prefs.delete(P + "webdav.passwordOrigin");
    logins.broken = true;
    await connect("webdav", "https://nas.example", "nasuser", "SECRET-nas");
    await restart();
    const sent = network();
    await expect((await restored("webdav")).list("/")).rejects.toThrow(/no saved password/);
    expect(sent).toEqual([]);
  });

  it("removes the old clear-text password when the new server's cannot be saved", async () => {
    prefs.set(P + "webdav.url", "https://old.example");
    prefs.set(P + "webdav._password", "SECRET-old");
    logins.broken = true;
    await connect("webdav", "https://new.example", "u", "SECRET-new");
    expect(prefs.has(P + "webdav._password")).toBe(false);
  });

  it("follows a server change made by an older version of the plugin", async () => {
    await connect("webdav", "https://first.example", "u", "SECRET-first");
    prefs.set(P + "webdav.url", "https://second.example"); // downgrade: URL and preference together
    prefs.set(P + "webdav._password", "SECRET-second");
    await restart();
    const sent = network();
    await (await restored("webdav")).list("/");
    expect(sent.at(-1)!.login).toBe("u:SECRET-second");
  });

  it("gives pcloud-webdav its own copy before webdav moves to another server", async () => {
    oldProfile("webdav", "pcloud-webdav");
    await connect("webdav", "https://nas.example", "nasuser", "SECRET-nas");
    const sent = network();
    await (await restored("pcloud-webdav")).list("/");
    expect(sent.at(-1)).toEqual({ url: "https://pcloud.example/", login: "pc:SECRET-pc" });
  });

  it("leaves pcloud-webdav its password when webdav is disconnected", async () => {
    oldProfile("webdav", "pcloud-webdav");
    await (await restored("webdav")).disconnect();
    const sent = network();
    await (await restored("pcloud-webdav")).list("/");
    expect(sent.at(-1)!.login).toBe("pc:SECRET-pc");
  });
});

describe("Disconnect with the store closed (C-03)", () => {
  it("never reuses the sign-in and deletes it at the unlock, saying so", async () => {
    const first = await oauth();
    await first.storeTokens("Dropbox", token("old"));
    logins.isLoggedIn = false;
    await first.removeTokens("Dropbox");
    expect((await credentials()).removalPending()).toBe(true);
    expect(await notices()).toContainEqual(expect.stringMatching(/Disconnected/));
    expect(await first.loadTokens("Dropbox")).toBeNull();
    expect(logins.prompts).toBe(0);

    logins.isLoggedIn = true;
    observers.get("passwordmgr-crypto-login").observe();
    await vi.waitFor(() => expect(logins.all()).toEqual([]));
    expect((await credentials()).removalPending()).toBe(false);
    expect(await notices()).toEqual([]);
  });

  it("does not delete the sign-in that replaced it", async () => {
    const first = await oauth();
    await first.storeTokens("Dropbox", token("old"));
    logins.isLoggedIn = false;
    await first.removeTokens("Dropbox");
    await first.storeTokens("Dropbox", token("new"));
    logins.isLoggedIn = true;
    observers.get("passwordmgr-crypto-login").observe();
    await (await credentials()).settleSecrets();
    expect((await first.loadTokens("Dropbox"))?.accessToken).toBe("access-new");
    expect((await credentials()).removalPending()).toBe(false);
  });

  it("still deletes it at the next start", async () => {
    const first = await oauth();
    await first.storeTokens("Dropbox", token("old"));
    logins.broken = true;
    await first.removeTokens("Dropbox");
    await restart();
    expect(logins.all()).toEqual([]);
  });
});

describe("password manager writes", () => {
  it("keeps the preference unless the value reads back exactly", async () => {
    prefs.set(P + "webdav._password", "SECRET-pw");
    logins.addLoginAsync = async (l: any) => logins.push({ ...l, password: l.password.slice(0, 3) });
    const { getSecret, SECRETS } = await credentials();
    expect(await getSecret(SECRETS.webdav)).toBe("SECRET-pw");
    expect(prefs.get(P + "webdav._password")).toBe("SECRET-pw");
  });

  it("keeps the newer of a stored token and a left-over preference", async () => {
    const { storeTokens, loadTokens } = await oauth();
    await storeTokens("Dropbox", token("newer", Date.now() + 7200e3));
    prefs.set(P + "dropbox._token", JSON.stringify(token("stale", 1000)));
    expect((await loadTokens("Dropbox"))?.accessToken).toBe("access-newer");
    expect(secretPrefs()).toEqual([]);
  });

  it("runs one operation at a time", async () => {
    const { setSecret } = await credentials();
    const search = logins.searchLoginsAsync;
    logins.searchLoginsAsync = async (q: any) => {
      const found = await search(q);
      await new Promise(resolve => setTimeout(resolve, 5));
      return found;
    };
    await Promise.all([setSecret("n", "one"), setSecret("n", "two")]);
    expect(logins.all().map((l: any) => l.password)).toEqual(["two"]);
  });

  it("removes duplicate logins", async () => {
    useLogins(11);
    for (const password of ["a", "b"]) {
      logins.push({ origin: "chrome://zotcloud", httpRealm: "n", username: password, password });
    }
    const { setSecret } = await credentials();
    expect(await setSecret("n", "c")).toBe(true);
    expect(logins.all().map((l: any) => l.password)).toEqual(["c"]);
  });
});
