import { beforeEach, describe, expect, it, vi } from "vitest";
import { freshProfile, logins, P, prefs, token, useLogins } from "./credential-helpers";

// G-17: the login manager answers from memory; logins.json follows about 1.5 s
// later. Clear text may leave prefs.js only after that.

const credentials = () => import("../../src/modules/core/credentials");
const webdav = () => import("../../src/modules/providers/webdav");
const oauth = () => import("../../src/modules/providers/oauth-helper");
const notices = async () =>
  (await import("../../src/modules/core/transfer-monitor")).transferMonitor.getState().notices.map(n => n.text);

/** Was each clear-text value's login on disk when its preference was removed? */
let removedEarly: string[];

beforeEach(() => {
  freshProfile();
  removedEarly = [];
  const Prefs = (globalThis as any).Zotero.Prefs;
  const clear = Prefs.clear;
  Prefs.clear = (name: string) => {
    if (name === P + "webdav._password" || name === P + "dropbox._token") {
      const onDisk = new Set(logins.disk.map((l: any) => l.guid));
      if (!logins.all().length || logins.all().some((l: any) => !onDisk.has(l.guid))) removedEarly.push(name);
    }
    clear(name);
  };
});

function oldProfile() {
  prefs.set(P + "webdav.url", "https://nas.example");
  prefs.set(P + "webdav.username", "nas");
  prefs.set(P + "webdav._password", "SECRET-dav");
}
const clearText = () => prefs.get(P + "webdav._password");
const start = async () => (await webdav()).prepareCredentials();

describe.each([7, 10, 11] as const)("clear text outlives the delayed write, Zotero %i (G-17)", (version) => {
  beforeEach(() => {
    oldProfile();
    useLogins(version);
  });

  it("removes it only once logins.json holds the login", async () => {
    logins.writes = 300;
    let done = false;
    const starting = start().then(() => { done = true; });
    await vi.waitFor(() => expect(logins.all()).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(clearText()).toBe("SECRET-dav");
    expect(done).toBe(false);
    await starting;
    expect(clearText()).toBeUndefined();
    expect(removedEarly).toEqual([]);
  });

  it("does not report a new sign-in as saved before it is written", async () => {
    logins.writes = 300;
    let saved: boolean | undefined;
    const saving = (await credentials()).setSecret("ZotCloud Dropbox", "value").then(v => { saved = v; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(saved).toBeUndefined();
    await saving;
    expect(saved).toBe(true);
    expect(logins.disk).toHaveLength(1);
  });
});

describe("when the write does not come (G-17)", () => {
  beforeEach(oldProfile);

  it("keeps the preference and finishes at a later occasion", async () => {
    logins.writes = "never";
    await start();
    expect(clearText()).toBe("SECRET-dav");
    logins.writes = 0;
    logins.push({ origin: "https://other", httpRealm: "x", username: "u", password: "p" }); // the file is written
    await (await credentials()).upgradeSecrets();
    await vi.waitFor(() => expect(clearText()).toBeUndefined());
  }, 15000);

  it("is not satisfied by somebody else's newer login in the file", async () => {
    logins.writes = "never";
    logins.disk = [{ guid: "{other}", timePasswordChanged: 1e9 }];
    await start();
    expect(clearText()).toBe("SECRET-dav");
  }, 15000);

  it("says a new sign-in is not on disk yet", async () => {
    logins.writes = "never";
    expect(await (await credentials()).setSecret("ZotCloud Dropbox", "value")).toBe(false);
    expect(await notices()).toEqual([expect.stringMatching(/not written/)]);
  }, 15000);

  it("does not wait again where there is no logins.json", async () => {
    logins.writes = "nofile";
    await start();
    expect(clearText()).toBe("SECRET-dav");
    const began = Date.now();
    await start();
    await (await credentials()).setSecret("ZotCloud pCloud", "value");
    expect(Date.now() - began).toBeLessThan(500);
    const reads = logins.reads;
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(logins.reads).toBe(reads); // nothing keeps polling
  }, 15000);

  it("does not hold up whoever only reads the password", async () => {
    logins.writes = "never";
    const began = Date.now();
    await (await credentials()).upgradeSecrets();
    expect((await (await credentials()).getSecret("ZotCloud WebDAV"))).toBe("SECRET-dav");
    expect(Date.now() - began).toBeLessThan(500);
  });

  it("never brings a replaced password back", async () => {
    logins.writes = "never";
    const { setSecret, getSecret } = await credentials();
    await setSecret("ZotCloud WebDAV", "SECRET-changed");
    expect(clearText()).toBeUndefined();
    expect(await getSecret("ZotCloud WebDAV")).toBe("SECRET-changed");
  }, 15000);

  it("keeps a token's clear text until the refreshed one is written", async () => {
    prefs.set(P + "dropbox._token", JSON.stringify(token("old", 1)));
    logins.writes = 300;
    const saving = (await oauth()).storeTokens("Dropbox", token("new"));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(prefs.get(P + "dropbox._token")).toBeDefined();
    await saving;
    expect(prefs.get(P + "dropbox._token")).toBeUndefined();
    expect(removedEarly).toEqual([]);
  });

  it("does not take the older file entry for a changed password", async () => {
    const { setSecret } = await credentials();
    prefs.delete(P + "webdav._password");
    await setSecret("ZotCloud WebDAV", "first");
    logins.writes = "never";
    expect(await setSecret("ZotCloud WebDAV", "second")).toBe(false);
  }, 15000);

  it("keeps a password from the URL until the saved one is on disk", async () => {
    prefs.delete(P + "webdav._password");
    prefs.set(P + "webdav.url", "https://nas:SECRET-url@nas.example");
    logins.writes = "never";
    await start();
    await start();
    expect(prefs.get(P + "webdav.url")).toContain("SECRET-url");
    logins.writes = 0;
    logins.push({ origin: "https://other", httpRealm: "x", username: "u", password: "p" });
    await start();
    expect(prefs.get(P + "webdav.url")).toBe("https://nas.example");
  }, 20000);
});
