import { beforeEach, describe, expect, it, vi } from "vitest";
import { transferMonitor } from "../../src/modules/core/transfer-monitor";
import { awaitsDecision, enterPassphrase, folderRecord } from "../../src/modules/crypto/folder";
import { CloudGate, gated } from "../../src/modules/providers/cloud-gate";
import { damageStatus, encryptionForm, encryptionStatus } from "../../src/modules/ui/encryption-settings";
import { Cloud, createClient } from "./file-world";
import { ENCRYPTED } from "./sealed-world";
import { MemoryCloud, Profile, str, useDisk } from "./crypto-cloud";

const PASS = "patru cuvinte fara legatura";
const F = "/ZotCloud";
let cloud: MemoryCloud, profile: Profile;

const webCrypto = globalThis.crypto; // a simulated client replaces it

beforeEach(() => {
  vi.stubGlobal("crypto", webCrypto);
  vi.restoreAllMocks();
  document.body.textContent = "";
  transferMonitor.clearNotice("credentials"); // of a test before
  cloud = new MemoryCloud();
  profile = new Profile();
  useDisk();
});

const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const type = (id: string, value: string) => { input(id).value = value; };
const tick = () => { input("zotcloud-encrypt-folder").click(); };
const settle = () => vi.waitFor(() => { if (!document.querySelector("[role=alert]")!.textContent) throw new Error("waiting"); });

function form(options = {}) {
  const made = encryptionForm(document, options);
  document.body.appendChild(made.element);
  return made;
}

describe("connection form", () => {
  it("off by default; the fields and the warning appear when it is ticked", () => {
    const { element } = form();
    const details = element.children[1] as HTMLElement;
    expect([input("zotcloud-encrypt-folder").checked, details.style.display]).toEqual([false, "none"]);
    tick();
    expect(details.style.display).toBe("");
    expect(details.textContent).toContain("zotcloud-enc-warning");
    expect(input("zotcloud-passphrase").type).toBe("password");
    expect(input("zotcloud-passphrase-again").type).toBe("password");
  });
  it("creates, and clears what was typed", async () => {
    const made = form();
    tick();
    type("zotcloud-passphrase", PASS);
    type("zotcloud-passphrase-again", PASS);
    expect(await made.prepare(cloud.provider(), "webdav", F)).toMatchObject({ folder: F, encrypted: true, warning: "" });
    expect(folderRecord("webdav")!.state).toBe("encrypted");
    expect(input("zotcloud-passphrase").value + input("zotcloud-passphrase-again").value).toBe("");
  });
  it("an existing encrypted folder asks for its passphrase, whatever was ticked", async () => {
    const first = form();
    tick();
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    await first.prepare(cloud.provider(), "webdav", F);
    document.body.textContent = "";
    new Profile();
    const second = form();
    await expect(second.prepare(cloud.provider(), "webdav", F)).rejects.toThrow("zotcloud-enc-needs-passphrase");
    expect(input("zotcloud-encrypt-folder").checked).toBe(true);
    type("zotcloud-passphrase", PASS);
    await second.prepare(cloud.provider(), "webdav", F);
    expect(folderRecord("webdav")!.state).toBe("encrypted");
  });
  it("a folder with data is refused with encryption and accepted without", async () => {
    await cloud.provider().upload(`${F}/manifest.json`, "{}");
    const made = form();
    tick();
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    await expect(made.prepare(cloud.provider(), "webdav", F)).rejects.toThrow("zotcloud-enc-folder-not-empty");
    tick();
    await made.prepare(cloud.provider(), "webdav", F);
    expect(folderRecord("webdav")).toEqual({ state: "plain", folder: F });
  });
  it("a passphrase that could not be saved is said", async () => {
    profile.logins.broken = true;
    const made = form({ ownFolder: F, ticked: true });
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    expect(await made.prepare(cloud.provider(), "dropbox", F)).toMatchObject({ folder: `${F}-encrypted`, encrypted: true, warning: "zotcloud-enc-session-only" });
    expect(JSON.stringify([...profile.prefs])).not.toContain("cuvinte");
  });
});

describe("a connection that fails after its folder was prepared", () => {
  it.each([true, false])("leaves the former decision as it was (encrypted: %s)", async (encrypted) => {
    const before = form();
    if (encrypted) { tick(); type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS); }
    await before.prepare(cloud.provider(), "webdav", F);
    const [prefs, logins] = [new Map(profile.prefs), profile.logins.all().map((l: any) => l.password)];
    document.body.textContent = "";
    const next = form({ ticked: true });
    type("zotcloud-passphrase", "cu totul alta fraza de acces"); type("zotcloud-passphrase-again", "cu totul alta fraza de acces");
    const { undo } = await next.prepare(cloud.provider(), "webdav", "/New");
    expect(folderRecord("webdav")).toMatchObject({ folder: "/New" });
    await undo();
    expect(profile.prefs).toEqual(prefs);
    expect(profile.logins.all().map((l: any) => l.password)).toEqual(logins);
    await gated(cloud.provider(), "webdav", F).upload(`${F}/x`, "ok");
  });
  it("spaces around the folder name are not part of it", async () => {
    const made = form();
    const { folder, encrypted } = await made.prepare(cloud.provider(), "webdav", " /ZotCloud ");
    expect([folder, encrypted]).toEqual([F, false]);
  });
});

it("a passphrase that Zotero is slow to write to disk is not called unsaved", async () => {
  const made = form({ ticked: true });
  type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
  profile.logins.writes = "never";
  expect(await made.prepare(cloud.provider(), "webdav", F)).toMatchObject({ encrypted: true, warning: "" });
  expect(await enterPassphrase("webdav", PASS)).toBe(true);
}, 20000);

describe("damaged files in the cloud", () => {
  const show = (lists: string[], engine: any, changed = vi.fn()) => {
    const element = damageStatus(document, { key: "webdav", provider: { damagedLists: lists } as any }, engine, changed);
    document.body.appendChild(element);
    return { element, changed, click: () => element.querySelector("button")!.click() };
  };
  it("nothing is shown when all is well", () => {
    expect(show([], { damagedFiles: () => [] }).element.childElementCount).toBe(0);
  });
  it("a list is made again only on a click, and the user is told where the copy is", async () => {
    const notice = vi.spyOn(transferMonitor, "notice");
    const rebuildLists = vi.fn(async () => ({ copies: ["manifest.damaged-1.json"], unlisted: 2 }));
    const { element, changed, click } = show(["manifest.json"], { damagedFiles: () => [], rebuildLists });
    expect(element.textContent).toBe("zotcloud-enc-rebuild-whatzotcloud-enc-rebuild");
    expect(rebuildLists).not.toHaveBeenCalled();
    click();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(rebuildLists).toHaveBeenCalledWith("webdav");
    expect(notice.mock.calls[0][1]).toBe("zotcloud-enc-rebuilt zotcloud-enc-rebuilt-unlisted");
  });
  it("a failure is shown there, and nothing goes on", async () => {
    const { element, changed, click } = show(["manifest.json"], { damagedFiles: () => [], rebuildLists: async () => { throw new Error("507 full"); } });
    click();
    await vi.waitFor(() => expect(element.textContent).toContain("507 full"));
    expect(changed).not.toHaveBeenCalled();
  });
  it("change files are named, and left out only on a click", async () => {
    const files = [{ mark: "log/x/1.json", name: "1.json", device: "Laptop" }];
    const goOnWithout = vi.fn(async () => {});
    const { changed, click } = show([], { damagedFiles: () => files, goOnWithout });
    expect(goOnWithout).not.toHaveBeenCalled();
    click();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(goOnWithout).toHaveBeenCalledWith("webdav", files);
  });
});

describe("connection card", () => {
  const actions = () => ({ changed: vi.fn(), newFolder: vi.fn() });
  const card = (gate: CloudGate, act = actions()) => {
    document.body.appendChild(encryptionStatus(document, { key: "webdav", provider: gate, cloudFolder: F }, act));
    return act;
  };
  const press = (label: string) =>
    ([...document.querySelectorAll("button")].find(b => b.textContent === label) as HTMLButtonElement).click();

  it("explains the old option and offers two choices, neither taken by itself", async () => {
    profile.prefs.set("extensions.zotcloud.encryptData", true);
    const gate = gated(cloud.provider(), "webdav", F);
    const act = card(gate);
    expect(document.querySelector("[role=alert]")!.textContent).toBe("zotcloud-enc-decide");
    expect([...document.querySelectorAll("button")].map(b => b.textContent))
      .toEqual(["zotcloud-enc-choice-continue", "zotcloud-enc-choice-new-folder"]);
    expect(awaitsDecision("webdav", F)).toBe(true);
    press("zotcloud-enc-choice-new-folder");
    expect(act.newFolder).toHaveBeenCalledTimes(1);
    expect(awaitsDecision("webdav", F)).toBe(true);
    press("zotcloud-enc-choice-continue");
    expect(act.changed).toHaveBeenCalledTimes(1);
    await gate.upload(`${F}/x`, "ok");
    expect(cloud.requests.some(r => r.op === "DELETE")).toBe(false);
  });
  it("G-20: any decision clears the notice that uploads are stopped, and only that connection's", async () => {
    const texts = () => transferMonitor.getState().notices.map(n => n.text).filter(text => text.includes("decide"));
    const stopped = () => { for (const key of ["webdav", "dropbox"]) transferMonitor.notice(`sync:${key}`, `${key}: zotcloud-enc-decide`); };
    profile.prefs.set("extensions.zotcloud.encryptData", true);
    stopped();
    card(gated(cloud.provider(), "webdav", F));
    press("zotcloud-enc-choice-new-folder");
    expect(texts()).toHaveLength(2); // nothing is decided yet
    const made = form({ ticked: true });
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    await made.prepare(cloud.provider(), "webdav", "/New");
    expect(texts()).toEqual(["dropbox: zotcloud-enc-decide"]);
    stopped();
    press("zotcloud-enc-choice-continue");
    expect(texts()).toEqual(["dropbox: zotcloud-enc-decide"]);
    transferMonitor.clearNotice("sync:dropbox");
  });
  it("asks for a passphrase that is missing", async () => {
    const made = form({ ticked: true });
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    await made.prepare(cloud.provider(), "webdav", F);
    profile.logins.all().length = 0;
    document.body.textContent = "";
    const act = card(gated(cloud.provider(), "webdav", F));
    await settle();
    expect(document.querySelector("[role=alert]")!.textContent).toBe("zotcloud-enc-passphrase-missing");
    type("zotcloud-passphrase-webdav", PASS);
    press("zotcloud-enc-save");
    await vi.waitFor(() => expect(act.changed).toHaveBeenCalled());
    expect(profile.logins.all()[0].password).toBe(PASS);
  });
  it("offers to accept a restored backup only after one was noticed", async () => {
    const made = form({ ticked: true });
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    await made.prepare(cloud.provider(), "webdav", F);
    const gate = gated(cloud.provider(), "webdav", F);
    await gate.upload(`${F}/manifest.json`, "old");
    const saved = [...cloud.files].map(([p, f]) => [p, f.data] as const);
    await gate.upload(`${F}/manifest.json`, "new");
    document.body.textContent = "";
    card(gate);
    expect(document.querySelectorAll("button")).toHaveLength(0);
    for (const [p, data] of saved) cloud.put(p, data);
    await gate.download(`${F}/manifest.json`).catch(() => {});
    document.body.textContent = "";
    const act = card(gate);
    press("zotcloud-enc-accept");
    await vi.waitFor(() => expect(act.changed).toHaveBeenCalled());
    expect(str(await gate.download(`${F}/manifest.json`))).toBe("old");
  });
});

it.skipIf(ENCRYPTED)("a sync without the passphrase sends nothing and gives one notice, however often it runs", async () => {
  const made = form({ ticked: true });
  type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
  await made.prepare(cloud.provider(), "webdav", F);
  const record = profile.prefs.get("extensions.zotcloud.encryption.webdav");
  profile.logins.all().length = 0;

  const client = await createClient(new Cloud(), "devA");
  client.prefs.set("extensions.zotcloud.encryption.webdav", record);
  client.engine.addProvider("webdav", cloud.provider(), F);
  client.add("P1", "MARKER");
  cloud.requests = [];
  for (const manual of [false, true]) await client.sync({ manual });
  expect(cloud.requests).toEqual([]);
  expect(client.monitor.getState().notices.map((n: any) => n.text).filter((t: string) => t.includes("zotcloud-enc")))
    .toEqual(["webdav: zotcloud-enc-passphrase-missing"]);
});

it.skipIf(ENCRYPTED)("a sync with a locked password store sends nothing and gives one notice for all connections", async () => {
  type Notice = { text: string };
  const keys = ["webdav", "dropbox"];
  for (const key of keys) {
    document.body.textContent = "";
    const made = form({ ticked: true });
    type("zotcloud-passphrase", PASS); type("zotcloud-passphrase-again", PASS);
    await made.prepare(cloud.provider(), key, `${F}-${key}`);
  }
  const client = await createClient(new Cloud(), "devA");
  for (const key of keys) {
    client.prefs.set(`extensions.zotcloud.encryption.${key}`, profile.prefs.get(`extensions.zotcloud.encryption.${key}`));
    client.engine.addProvider(key, cloud.provider(), `${F}-${key}`);
  }
  client.add("P1", "MARKER");
  profile.logins.isLoggedIn = false;
  cloud.requests = [];
  for (const manual of [false, true]) await client.sync({ manual });
  expect(cloud.requests).toEqual([]);
  expect(client.monitor.getState().notices.map((n: Notice) => n.text).filter((t: string) => /locked/.test(t)))
    .toEqual([expect.stringContaining("To sync, unlock it")]);
});
