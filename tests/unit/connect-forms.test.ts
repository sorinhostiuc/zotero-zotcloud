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
    getProvider: () => null,
    addProvider: vi.fn(),
    removeProvider: vi.fn(),
    initialSyncForConnection: vi.fn(async () => {}),
    startPeriodicSync: vi.fn(),
    stop: vi.fn(),
  };
  const Zotero = (globalThis as any).Zotero;
  Zotero.ZotCloud = { syncEngine: engine, stateManager: { deviceId: "d", getDeviceName: () => "lab" } };
  Zotero.HTTP = {
    request: async (_m: string, url: string) => {
      requests.push(url);
      return { status: 207, responseText: "<multistatus xmlns='DAV:'/>" };
    },
  };
  (globalThis as any).Services.prompt = { confirm: () => { confirmations++; return confirmAnswer; } };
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
    provider: { getName: () => "Dropbox", disconnect: () => oauth.removeTokens("Dropbox") },
  }];
  engine.removeProvider = () => { engine.connections = []; };
  document.body.innerHTML = '<div id="zotcloud-settings-root"></div>';
  const { initPreferences } = await import("../../src/modules/ui/preferences");
  initPreferences(document);
  logins.isLoggedIn = false; // the user cancels the unlock dialog
  button(document, "Disconnect").click();
  await settled();
  expect(document.body.textContent).toContain("removed as soon as you unlock it");
});
