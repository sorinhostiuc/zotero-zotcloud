import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { freshProfile, logins, P, prefs } from "./credential-helpers";

let engine: any;
let confirmAnswer: boolean;
let confirmations: number;
let requests: string[];

beforeEach(() => {
  freshProfile();
  confirmAnswer = true;
  confirmations = 0;
  requests = [];
  engine = {
    connections: [] as any[],
    getConnections() { return this.connections; },
    damagedFiles: () => [],
    getProvider: () => null,
    addProvider: vi.fn(),
    removeProvider: vi.fn(),
    initialSyncForConnection: vi.fn(async () => {}),
    startPeriodicSync: vi.fn(),
    stop: vi.fn(),
    stopPeriodicSync: vi.fn(),
  };
  const Zotero = (globalThis as any).Zotero;
  Zotero.ZotCloud = { syncEngine: engine, stateManager: { deviceId: "d", getDeviceName: () => "lab" } };
  Zotero.HTTP = {
    request: async (_m: string, url: string) => {
      requests.push(url);
      if (url.endsWith("/encryption.json")) return { status: 404, responseText: "" };
      return { status: 207, responseText: "<multistatus xmlns='DAV:'/>" };
    },
  };
  (globalThis as any).Services.prompt = { confirmEx: () => { confirmations++; return confirmAnswer ? 0 : 1; } };
});

afterEach(() => vi.unstubAllGlobals());

const button = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find(b => b.textContent === text)!;
const settled = () => new Promise(resolve => setTimeout(resolve, 20));

async function webdavForm() {
  document.body.innerHTML = '<div id="zotcloud-settings-root"></div>';
  const { initPreferences } = await import("../../src/modules/ui/preferences");
  initPreferences(document);
  [...document.querySelectorAll<HTMLElement>(".zotcloud-dropdown > div:last-child > div")]
    .find(e => e.textContent === "WebDAV (custom server)")!.click();
  const list = document.querySelector(".zotcloud-provider-list")!;
  button(list, "Connect").click();
  const form = document.getElementById("zotcloud-webdav-config")!;
  return {
    form,
    fill(url: string) {
      const [u, user, pass] = form.querySelectorAll("input");
      u.value = url;
      user.value = "u";
      pass.value = "SECRET-form";
    },
    status: () => form.lastElementChild!.textContent,
  };
}

describe("WebDAV connection form", () => {
  it("saves the sign-in on Connect", async () => {
    const { form, fill } = await webdavForm();
    fill("https://dav.example");
    button(form, "Connect").click();
    await settled();
    expect(logins.all().map((l: any) => l.password)).toEqual(["SECRET-form"]);
    expect(prefs.get(P + "webdav.url")).toBe("https://dav.example");
    expect(confirmations).toBe(0);
  });

  it("asks before connecting over http and does nothing on Cancel", async () => {
    const { form, fill } = await webdavForm();
    fill("http://dav.example");
    confirmAnswer = false;
    button(form, "Connect").click();
    await settled();
    expect(confirmations).toBe(1);
    expect(requests).toEqual([]);
    expect([...prefs]).toEqual([]);
    expect(engine.addProvider).not.toHaveBeenCalled();
  });

  it("connects once on a double click", async () => {
    const { form, fill } = await webdavForm();
    fill("https://dav.example");
    const connect = button(form, "Connect");
    connect.click();
    connect.disabled = false; // as from a second settings window
    connect.click();
    await settled();
    expect(engine.addProvider).toHaveBeenCalledTimes(1);
  });

  it("says that a failed first sync is tried again", async () => {
    engine.initialSyncForConnection = vi.fn(async () => { throw new Error("upload failed"); });
    const { form, fill } = await webdavForm();
    fill("https://dav.example");
    button(form, "Connect").click();
    await settled();
    expect(document.body.textContent).toContain("upload failed It is tried again at the next sync.");
    expect(engine.startPeriodicSync).toHaveBeenCalled();
  });
});

it("tells the user when Disconnect has to wait for the unlock", async () => {
  const oauth = await import("../../src/modules/providers/oauth-helper");
  await oauth.storeTokens("Dropbox", { accessToken: "a", expiresAt: 0, tokenType: "b" });
  engine.connections = [{
    key: "dropbox", enabled: true, lastSyncedTimestamp: 0, cloudFolder: "/ZotCloud",
    provider: { getName: () => "Dropbox", damagedLists: [], disconnect: () => oauth.removeTokens("Dropbox") },
  }];
  engine.removeProvider = () => { engine.connections = []; };
  document.body.innerHTML = '<div id="zotcloud-settings-root"></div>';
  const { initPreferences } = await import("../../src/modules/ui/preferences");
  initPreferences(document);
  logins.isLoggedIn = false;
  logins.answer = "cancel";
  button(document, "Disconnect").click();
  await settled();
  document.getElementById("zotcloud-confirm-accept")!.click();
  await settled();
  expect(document.body.textContent).toContain("removed as soon as you unlock it");
});

describe("connecting with a locked, empty store (C-09)", () => {
  async function filled() {
    logins.isLoggedIn = false;
    const made = await webdavForm();
    made.fill("https://dav.example");
    return made;
  }

  it("asks once and saves the sign-in", async () => {
    const { form } = await filled();
    button(form, "Connect").click();
    await settled();
    expect(logins.dialogs).toBe(1);
    expect(logins.all().map((l: any) => l.password)).toEqual(["SECRET-form"]);
  });

  it("saves nothing on Cancel, says why, and can be tried again", async () => {
    const { form, status } = await filled();
    logins.answer = "cancel";
    button(form, "Connect").click();
    await settled();
    expect(logins.dialogs).toBe(1);
    expect(status()).toMatch(/still locked, so nothing was saved/);
    expect([...prefs]).toEqual([]);
    expect(requests).toEqual([]);
    expect(engine.addProvider).not.toHaveBeenCalled();
    expect(form.querySelectorAll("input")[2].value).toBe("SECRET-form");

    logins.answer = "accept";
    button(form, "Connect").click();
    await settled();
    expect(logins.dialogs).toBe(2);
    expect(logins.all()).toHaveLength(1);
    expect(engine.addProvider).toHaveBeenCalledTimes(1);
  });

  it("asks before importing Zotero's own password, and says why on Cancel", async () => {
    logins.isLoggedIn = false;
    logins.answer = "cancel";
    const { form, status } = await webdavForm();
    button(form, "Import from Zotero").click();
    await settled();
    expect(logins.dialogs).toBe(1);
    expect(status()).toMatch(/still locked/);
  });

  it("does not ask for Test Connection, which saves nothing", async () => {
    const { form } = await filled();
    button(form, "Test Connection").click();
    await settled();
    expect(logins.dialogs).toBe(0);
  });

  it("asks before an OAuth connect and changes nothing on Cancel", async () => {
    logins.isLoggedIn = false;
    logins.answer = "cancel";
    prefs.set(P + "dropbox.clientId", "before");
    document.body.innerHTML = '<div id="zotcloud-settings-root"></div>';
    const { initPreferences } = await import("../../src/modules/ui/preferences");
    initPreferences(document);
    [...document.querySelectorAll<HTMLElement>(".zotcloud-dropdown > div:last-child > div")]
      .find(e => e.textContent === "Dropbox (OAuth)")!.click();
    button(document.querySelector(".zotcloud-provider-list")!, "Connect").click();
    const form = document.getElementById("zotcloud-oauth-config")!;
    form.querySelector("input")!.value = "typed";
    button(form, "Authenticate & Connect").click();
    await settled();
    expect(logins.dialogs).toBe(1);
    expect(form.textContent).toContain("still locked");
    expect(prefs.get(P + "dropbox.clientId")).toBe("before");
    expect(engine.addProvider).not.toHaveBeenCalled();
    expect(button(form, "Authenticate & Connect").disabled).toBe(false);
  });
});

describe("encryption in the connection form", () => {
  it("an encrypted folder is not connected without its passphrase, and nothing is saved", async () => {
    const { createHeader } = await import("../../src/modules/crypto/format");
    const { text } = await createHeader("patru cuvinte fara legatura");
    const request = (globalThis as any).Zotero.HTTP.request;
    (globalThis as any).Zotero.HTTP.request = async (m: string, url: string, o: any) => {
      if (!url.endsWith("/encryption.json")) return request(m, url, o);
      const response = new TextEncoder().encode(text).buffer;
      return { status: 200, response, responseText: text, getResponseHeader: () => null };
    };
    const { form, fill, status } = await webdavForm();
    fill("https://dav.example");
    button(form, "Connect").click();
    await vi.waitFor(() => expect(status()).toContain("zotcloud-enc-needs-passphrase"));
    expect(engine.addProvider).not.toHaveBeenCalled();
    expect(logins.all()).toEqual([]);
    expect((document.getElementById("zotcloud-encrypt-folder") as HTMLInputElement).checked).toBe(true);
  });

  it.each([["webdav", "zotcloud-webdav-config"], ["dropbox", "zotcloud-oauth-config"]])(
    "the second choice on the card of %s opens its form for a new encrypted folder", async (key, id) => {
      prefs.set(P + "encryptData", true);
      const { gated } = await import("../../src/modules/providers/cloud-gate");
      engine.connections = [{ key, enabled: true, cloudFolder: "/ZotCloud", lastSyncedTimestamp: 0,
        provider: gated({ getName: () => key } as any, key, "/ZotCloud") }];
      await webdavForm().catch(() => null); // draws the settings
      button(document, "zotcloud-enc-choice-new-folder").click();
      const form = document.getElementById(id)!;
      expect(form.querySelector<HTMLInputElement>("#zotcloud-encrypt-folder")!.checked).toBe(true);
      expect([...form.querySelectorAll("input")].map(i => i.value)).toContain("/ZotCloud-encrypted");
      expect(prefs.get(P + "encryptData")).toBe(true);
    });

  it.each([false, true])("the OAuth form makes the encrypted folder before it connects, and forgets it if that fails (%s)", async (fails) => {
    const { DropboxProvider } = await import("../../src/modules/providers/dropbox");
    const { MemoryCloud } = await import("./crypto-cloud");
    const errors = await import("../../src/modules/utils/errors");
    const cloud = new MemoryCloud();
    const provider = cloud.provider({ errors });
    for (const name of ["authenticate", "upload", "delete", "list", "mkdir", "writeVersioned", "readVersioned", "download"] as const) {
      vi.spyOn(DropboxProvider.prototype, name).mockImplementation(provider[name]);
    }
    prefs.set(P + "encryptData", true);
    const { gated } = await import("../../src/modules/providers/cloud-gate");
    engine.connections = [{ key: "dropbox", enabled: true, cloudFolder: "/ZotCloud", lastSyncedTimestamp: 0,
      provider: gated(provider, "dropbox", "/ZotCloud") }];
    await webdavForm().catch(() => null);
    button(document, "zotcloud-enc-choice-new-folder").click();
    const form = document.getElementById("zotcloud-oauth-config")!;
    form.querySelector<HTMLInputElement>("input")!.value = "client";
    for (const id of ["zotcloud-passphrase", "zotcloud-passphrase-again"]) {
      form.querySelector<HTMLInputElement>(`#${id}`)!.value = "patru cuvinte fara legatura";
    }
    if (fails) engine.addProvider.mockImplementation(() => { throw new Error("not saved"); });
    button(form, "Authenticate & Connect").click();
    await vi.waitFor(() => expect(engine.addProvider).toHaveBeenCalledTimes(1), 5000);
    expect(engine.addProvider.mock.calls[0][2]).toBe("/ZotCloud-encrypted");
    if (fails) await vi.waitFor(() => expect(form.textContent).toContain("not saved"), 5000);
    expect(prefs.has(P + "encryption.dropbox")).toBe(!fails);
    expect(cloud.paths()).toEqual(["/ZotCloud-encrypted/encryption.json"]);
    vi.restoreAllMocks();
  });

  async function connectEncrypted(persist: () => Promise<void>) {
    const { WebDAVProvider } = await import("../../src/modules/providers/webdav");
    const { MemoryCloud } = await import("./crypto-cloud");
    const errors = await import("../../src/modules/utils/errors");
    const cloud = new MemoryCloud(), provider = cloud.provider({ errors });
    for (const name of ["authenticate", "upload", "delete", "list", "mkdir", "writeVersioned", "readVersioned", "download"] as const) {
      vi.spyOn(WebDAVProvider.prototype, name).mockImplementation(provider[name]);
    }
    vi.spyOn(WebDAVProvider.prototype, "persist").mockImplementation(persist);
    const made = await webdavForm();
    made.fill("https://dav.example");
    document.getElementById("zotcloud-encrypt-folder")!.click();
    for (const id of ["zotcloud-passphrase", "zotcloud-passphrase-again"]) {
      (document.getElementById(id) as HTMLInputElement).value = "patru cuvinte fara legatura";
    }
    return made;
  }

  it("K-01: a connection that cannot be saved leaves the former decision, and says why", async () => {
    prefs.set(P + "encryption.webdav", JSON.stringify({ state: "plain", folder: "/ZotCloud" }));
    const { form, status } = await connectEncrypted(async () => { throw new Error("disk full"); });
    button(form, "Connect").click();
    await vi.waitFor(() => expect(status()).toContain("disk full"), 5000);
    expect(JSON.parse(prefs.get(P + "encryption.webdav"))).toEqual({ state: "plain", folder: "/ZotCloud" });
    expect(engine.addProvider).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("K-07: an encrypted folder does not become the default for other services", async () => {
    prefs.set(P + "cloudFolderPath", "/Library");
    const { form } = await connectEncrypted(async () => {});
    (form.querySelector('input[placeholder="/ZotCloud"]') as HTMLInputElement).value = "/Secret";
    button(form, "Connect").click();
    await vi.waitFor(() => expect(engine.addProvider).toHaveBeenCalled(), 5000);
    expect(engine.addProvider.mock.calls[0][2]).toBe("/Secret");
    expect(prefs.get(P + "cloudFolderPath")).toBe("/Library");
    vi.restoreAllMocks();
  });

  it("Disconnect says that the passphrase goes too", async () => {
    engine.connections = [{ key: "dropbox", enabled: true, cloudFolder: "/ZotCloud", lastSyncedTimestamp: 0,
      provider: { getName: () => "Dropbox", damagedLists: [], encrypted: true, disconnect: async () => {} } }];
    document.body.innerHTML = '<div id="zotcloud-settings-root"></div>';
    const { initPreferences } = await import("../../src/modules/ui/preferences");
    initPreferences(document);
    button(document, "Disconnect").click();
    await settled();
    expect(document.body.textContent).toContain("zotcloud-enc-disconnect-note");
  });
});
