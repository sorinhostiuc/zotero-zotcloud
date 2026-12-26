import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  freshProfile, logins, observers, P, prefs, token, useLogins,
} from "./credential-helpers";

// G-14: with a primary password the store is locked at every start, so the
// upgrade from a version that kept secrets in preferences cannot happen then.

const credentials = () => import("../../src/modules/core/credentials");
const webdav = () => import("../../src/modules/providers/webdav");
const oauth = () => import("../../src/modules/providers/oauth-helper");
const notices = async () =>
  (await import("../../src/modules/core/transfer-monitor")).transferMonitor.getState().notices;

let flushes: number;
let sent: string[];

beforeEach(() => {
  freshProfile();
  flushes = 0;
  (globalThis as any).Services.prefs = { savePrefFile: () => flushes++ };
  sent = [];
  (globalThis as any).Zotero.HTTP = {
    request: async (_m: string, _u: string, options: any) => {
      sent.push(atob(options.headers.Authorization.replace("Basic ", "")));
      return { status: 207, responseText: "<multistatus xmlns='DAV:'/>", getResponseHeader: () => null };
    },
  };
});
afterEach(() => vi.unstubAllGlobals());

const CLEAR = [
  "webdav._password", "gdrive.clientSecret", "pcloud.clientSecret",
  "googledrive._token", "dropbox._token", "pcloud._token",
];
const clearText = () => CLEAR.filter(k => prefs.get(P + k));
const saved = () => Object.fromEntries(logins.all().map((l: any) => [l.httpRealm, l.password]));

function oldProfile(connections = ["webdav", "dropbox"]) {
  prefs.set(P + "providers", JSON.stringify(connections.map(key => ({ key }))));
  prefs.set(P + "webdav.url", "https://nas.example");
  prefs.set(P + "webdav.username", "nas");
  prefs.set(P + "webdav._password", "SECRET-dav");
  prefs.set(P + "gdrive.clientSecret", "SECRET-gd");
  prefs.set(P + "pcloud.clientSecret", "SECRET-pcs");
  for (const name of ["googledrive", "dropbox", "pcloud"]) {
    prefs.set(`${P}${name}._token`, JSON.stringify(token(name)));
  }
}

async function start() {
  await (await webdav()).prepareCredentials();
}

async function startLocked(version: 7 | 10 | 11 = 10) {
  useLogins(version);
  logins.isLoggedIn = false;
  await start();
}

async function expectMoved() {
  expect(clearText()).toEqual([]);
  expect(saved()).toMatchObject({
    "ZotCloud WebDAV": "SECRET-dav",
    "ZotCloud gdrive clientSecret": "SECRET-gd",
    "ZotCloud pcloud clientSecret": "SECRET-pcs",
  });
  expect(Object.keys(saved())).toEqual(expect.arrayContaining(
    ["ZotCloud GoogleDrive", "ZotCloud Dropbox", "ZotCloud pCloud"]));
  expect((await notices()).map(n => n.text)).not.toContainEqual(expect.stringMatching(/unprotected/));
  expect(flushes).toBeGreaterThan(0);
}

describe.each([7, 10, 11] as const)("upgrade with a primary password, Zotero %i (G-14)", (version) => {
  beforeEach(() => oldProfile());

  it("keeps working from the old values while locked, without prompting, and says so", async () => {
    await startLocked(version);
    expect(clearText()).toEqual(CLEAR);
    await (await webdav()).prepareCredentials();
    const provider = new (await webdav()).WebDAVProvider("webdav");
    await provider.list("/ZotCloud");
    expect(sent).toEqual(["nas:SECRET-dav"]);
    expect((await (await oauth()).loadTokens("Dropbox"))?.accessToken).toBe("access-dropbox");
    expect((await notices()).map(n => n.text)).toEqual([expect.stringMatching(/locked.*unprotected/)]);
    expect(logins.prompts).toBe(0);
    expect(logins.dialogs).toBe(0);
  });

  it("moves them at the unlock the user makes in ZotCloud", async () => {
    await startLocked(version);
    await (await credentials()).unlockStore();
    await expectMoved();
  });

  it("moves them at an unlock made elsewhere in Zotero", async () => {
    await startLocked(version);
    logins.isLoggedIn = true;
    observers.get("passwordmgr-crypto-login").observe();
    await vi.waitFor(expectMoved);
  });
});

describe("unlocked without notice (G-14)", () => {
  beforeEach(async () => {
    oldProfile();
    await startLocked();
    logins.isLoggedIn = true;
  });

  it("moves everything before a sign-in is used", async () => {
    await (await oauth()).loadTokens("Dropbox");
    await expectMoved();
  });

  it("moves everything before the WebDAV password is used", async () => {
    await new (await webdav()).WebDAVProvider("webdav").list("/ZotCloud");
    await expectMoved();
  });

  it("moves everything at the next sync", async () => {
    const { ChangeLog } = await import("../../src/modules/core/change-log");
    vi.spyOn(ChangeLog, "init").mockResolvedValue();
    const { SyncEngine } = await import("../../src/modules/core/sync-engine");
    const engine = new SyncEngine({ deviceId: "d" } as any, { drainEvents: () => [] } as any) as any;
    engine.provider = {};
    engine.connections = [{ key: "webdav", enabled: false }];
    await engine.syncNow().catch(() => {});
    await expectMoved();
  });
});

describe("safety of the move (G-14)", () => {
  it("tells the user once, even after the notice is dismissed", async () => {
    oldProfile();
    await startLocked();
    const { transferMonitor } = await import("../../src/modules/core/transfer-monitor");
    expect(await notices()).toHaveLength(1);
    transferMonitor.clearNotice("credentials-unprotected");
    await (await credentials()).upgradeSecrets();
    expect(await notices()).toEqual([]);
  });

  it("says nothing when there is nothing left to move", async () => {
    await startLocked();
    expect(await notices()).toEqual([]);
  });

  it("does not replace a sign-in refreshed while locked with the old one", async () => {
    oldProfile();
    await startLocked();
    await (await oauth()).storeTokens("Dropbox", token("refreshed"));
    await (await credentials()).unlockStore();
    expect(JSON.parse(saved()["ZotCloud Dropbox"]).accessToken).toBe("access-refreshed");
    expect(clearText()).toEqual([]);
  });

  it("is harmless twice at once", async () => {
    oldProfile(["pcloud-webdav", "webdav"]);
    await startLocked();
    logins.isLoggedIn = true;
    const { upgradeSecrets } = await credentials();
    await Promise.all([upgradeSecrets(), upgradeSecrets()]);
    await upgradeSecrets();
    const names = logins.all().map((l: any) => l.httpRealm);
    expect(names).toEqual([...new Set(names)]);
    await expectMoved();
  });

  it("runs the provider step once for callers that overlap", async () => {
    const { setProviderUpgrade, upgradeSecrets } = await credentials();
    let runs = 0;
    setProviderUpgrade({ clearText: () => false, run: async () => { runs++; } });
    await Promise.all([upgradeSecrets(), upgradeSecrets()]);
    expect(runs).toBe(1);
  });

  it("does not try while locked, so the only notice is the true one", async () => {
    oldProfile(["webdav", "pcloud-webdav"]);
    await startLocked();
    await (await credentials()).upgradeSecrets();
    expect((await notices()).map(n => n.text)).toEqual([expect.stringMatching(/unprotected/)]);
  });

  it("keeps the preference when the write fails, and finishes later", async () => {
    oldProfile();
    await startLocked();
    logins.isLoggedIn = true;
    logins.broken = true;
    const { upgradeSecrets } = await credentials();
    await upgradeSecrets();
    expect(clearText()).toEqual(CLEAR);
    logins.broken = false;
    await upgradeSecrets();
    await expectMoved();
  });

  it("gives pcloud-webdav its copy after the unlock, not only in memory before", async () => {
    oldProfile(["webdav", "pcloud-webdav"]);
    await startLocked();
    expect(prefs.get(P + "pcloudWebdav.url")).toBeUndefined();
    await (await credentials()).unlockStore();
    expect(saved()["ZotCloud WebDAV pcloud-webdav"]).toBe("SECRET-dav");
  });
});

describe("a password inside the saved URL, store locked (G-14)", () => {
  beforeEach(() => {
    prefs.set(P + "providers", JSON.stringify([{ key: "webdav" }]));
    prefs.set(P + "webdav.url", "https://nas:SECRET-url@nas.example");
  });

  it("stays on disk until it has really been stored", async () => {
    await startLocked();
    await (await webdav()).prepareCredentials();
    expect(prefs.get(P + "webdav.url")).toContain("SECRET-url");
    expect((await notices()).length).toBeGreaterThan(0);
    await (await credentials()).unlockStore();
    expect(prefs.get(P + "webdav.url")).toBe("https://nas.example");
    expect(saved()["ZotCloud WebDAV"]).toBe("SECRET-url");
    expect(flushes).toBeGreaterThan(0);
  });

  it("does not replace a newer saved password", async () => {
    logins.push({
      origin: "chrome://zotcloud", httpRealm: "ZotCloud WebDAV", username: "nas", password: "SECRET-newer",
    });
    await start();
    expect(saved()["ZotCloud WebDAV"]).toBe("SECRET-newer");
    expect(prefs.get(P + "webdav.url")).toBe("https://nas.example");
  });
});
