import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachmentSync } from "../../src/modules/core/attachment-sync";
import { SyncEngine } from "../../src/modules/core/sync-engine";
import { transferMonitor } from "../../src/modules/core/transfer-monitor";
import { onShutdown } from "../../src/hooks";
import { GoogleDriveProvider } from "../../src/modules/providers/google-drive";
import { PCloudProvider } from "../../src/modules/providers/pcloud";
import { confirmPlan } from "../../src/modules/ui/confirm-plan";
import { appendFileActions, preparePush } from "../../src/modules/ui/file-actions";
import { initProgressWindow } from "../../src/modules/ui/progress-window";
import { PROVIDER_REQUESTS, retireInstance, sealProvider } from "../../src/modules/utils/lifecycle";
import { getPref, settleAttachmentLimit } from "../../src/modules/utils/prefs";

const Z = (globalThis as any).Zotero;
let prefs: Map<string, any>;
const set = (name: string, value: any) => prefs.set(`extensions.zotcloud.${name}`, value);

beforeEach(() => {
  prefs = new Map();
  Z.Prefs.get = vi.fn((name: string) => prefs.get(name));
  Z.Prefs.set = vi.fn((name: string, value: any) => { prefs.set(name, value); });
  transferMonitor.dispose();
});
afterEach(() => { vi.unstubAllGlobals(); delete Z.ZotCloud; });

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const byId = <T = HTMLButtonElement>(id: string) => document.getElementById(id) as unknown as T;
const texts = () => transferMonitor.getState().notices.map(n => n.text).join("\n");

describe("attachment size limit (U-01)", () => {
  it("keeps 'no limit' for a connected profile and gives a new one 100 MB", () => {
    settleAttachmentLimit(true);
    expect(getPref("maxAttachmentSize")).toBe(0);
    prefs.clear();
    settleAttachmentLimit(false);
    expect(getPref("maxAttachmentSize")).toBe(104857600);
    settleAttachmentLimit(true); // connected later: stays as it was given
    expect(getPref("maxAttachmentSize")).toBe(104857600);
    set("maxAttachmentSize", 52428800);
    settleAttachmentLimit(true);
    expect(getPref("maxAttachmentSize")).toBe(52428800);
  });

  it("shows a file left out in the indicator, until it fits", async () => {
    vi.stubGlobal("IOUtils", { exists: async () => true, stat: async () => ({ size: 200 * 1048576 }) });
    vi.stubGlobal("PathUtils", { join: (...p: string[]) => p.join("/"), filename: (p: string) => p.split("/").pop() });
    set("maxAttachmentSize", 104857600);
    const sync = new AttachmentSync({} as any, "/Z", "d");
    const item = {
      key: "BIG1", libraryID: 1, isAttachment: () => true,
      getDisplayTitle: () => "Big paper", getFilePathAsync: async () => "/x/big.pdf",
    };
    // Where the size is checked: readForUpload once lot FILES is merged.
    const check = () => ((sync as any).readForUpload || sync.uploadAttachment).call(sync, item);
    expect(["too-large", null]).toContain(await check());
    expect(texts()).toMatch(/Big paper was not uploaded: 200 MB/);
    set("maxAttachmentSize", 0);
    await check().catch(() => {}); // goes on past the size check
    expect(texts()).not.toContain("Big paper");
  });
});

describe("nothing follows stop() (U-03)", () => {
  const answer = (body: unknown) => ({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => body, text: async () => JSON.stringify(body),
  });

  it.each([
    ["Google Drive", () => new GoogleDriveProvider()],
    ["pCloud", () => new PCloudProvider()],
  ])("%s: an upload already under way makes no further request", async (_name, create) => {
    const provider: any = create();
    provider.token = { accessToken: "t", expiresAt: Date.now() + 3600000 };
    const fetch = vi.fn(async () => {
      sealProvider(provider); // the add-on is disabled while this is on its way
      return answer({ files: [{ id: "f" }], result: 0, metadata: { folderid: 1, contents: [] } });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(provider.upload("/Z/changelog/d/1.json", "[]")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("pCloud: a download does not follow its link after stop", async () => {
    const provider: any = new PCloudProvider();
    provider.token = { accessToken: "t", expiresAt: Date.now() + 3600000 };
    const fetch = vi.fn(async () => {
      sealProvider(provider);
      return answer({ result: 0, hosts: ["p.pcloud.com"], path: "/f" });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(provider.download("/Z/attachments/_manifest.json")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("every provider method that talks to a server is sealed", () => {
    const dir = join(__dirname, "../../src/modules/providers");
    const missing: string[] = [];
    for (const file of readdirSync(dir)) {
      if (!["webdav.ts", "google-drive.ts", "dropbox.ts", "pcloud.ts"].includes(file)) continue;
      let method = "";
      for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
        method = /^  (?:(?:private|public) )?(?:async )?(\w+)(?:<[^>]*>)?\(/.exec(line)?.[1] || method;
        if (/\bfetch\(|uploadRequest\(|Zotero\.HTTP\.request\(|new XMLHttpRequest/.test(line) &&
            !/^\s*(\*|\/\/)/.test(line) && !PROVIDER_REQUESTS.includes(method)) {
          missing.push(`${file}: ${method}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("lifecycle guards (U-04)", () => {
  const provider = () => ({ list: async () => [] as unknown[], getName: () => "fake" }) as any;

  it("loading the add-on retires the instance it finds", async () => {
    const hooks = { onShutdown: vi.fn() };
    const old = { hooks, syncEngine: { stop: vi.fn(), connections: [] } };
    Z.ZotCloud = old;
    vi.resetModules();
    await import("../../src/index");
    expect(hooks.onShutdown).toHaveBeenCalled();
    expect(old.syncEngine.stop).toHaveBeenCalled();
    expect(Z.ZotCloud).not.toBe(old);
  });

  it("stop() seals the provider of every connection", async () => {
    const engine = new SyncEngine({ deviceId: "d" } as any, { targets: new Set() } as any);
    const first = provider();
    const second = provider();
    engine.addProvider("webdav", first, "/Z");
    engine.addProvider("dropbox", second, "/Z");
    engine.stop();
    await expect(first.list()).rejects.toThrow();
    await expect(second.list()).rejects.toThrow();
  });

  it("retiring seals an old engine that does not seal its own", async () => {
    const connected = provider();
    const active = provider();
    retireInstance({ syncEngine: { stop: () => {}, connections: [{ provider: connected }], provider: active } });
    await expect(connected.list()).rejects.toThrow();
    await expect(active.list()).rejects.toThrow();
  });

  it("Escape answers no", async () => {
    const answer = confirmPlan(document, {
      title: "t", action: "go", targets: [], summary: "s", groups: [], irreversible: "i",
    });
    byId("zotcloud-confirm").dispatchEvent(new Event("cancel"));
    await expect(Promise.race([answer, tick().then(() => "still open")])).resolves.toBe(false);
  });

  it("shutdown leaves no Zotero.ZotCloud behind", () => {
    Z.ZotCloud = {};
    onShutdown();
    expect(Z.ZotCloud).toBeUndefined();
  });
});

const general = {
  title: "Push?", action: "Push", targets: [], summary: "s", groups: [], irreversible: "i",
};

describe("file operations of the engine", () => {
  const engine = () => ({
    planPush: vi.fn(async () => ({
      blockers: [] as string[], replaces: { itemsOnlyInCloud: ["Cloud item"] },
      attachmentsOnlyInCloud: [{ name: "only-there.pdf" }],
    })),
    pushToCloud: vi.fn(async () => "Pushed"),
    listMissingFiles: vi.fn(async () => [
      { id: "1", title: "One", fileName: "1.pdf", reason: "removed-here", inCloud: true },
      { id: "2", title: "Two", fileName: "2.pdf", reason: "error", error: "HTTP 500", inCloud: false },
    ]),
    recoverMissingFiles: vi.fn(async () => ({ done: 1, total: 1 })),
    listInterruptedOperations: vi.fn(async () => [
      { kind: "push", phase: "uploading", connection: "webdav", startedAt: 0, data: { created: ["/Z/half.json"] } },
      { kind: "delete", phase: "removing", connection: "webdav", startedAt: 0, data: { created: [] } },
      { kind: "cleanup", phase: "removing", connection: "webdav", startedAt: 0, data: { created: [] } },
    ]),
    resumeOperation: vi.fn(async () => "Finished"),
    planAbandonOperation: vi.fn(async (op: any) => ({ remove: [...op.data.created], kept: [] })),
    abandonOperation: vi.fn(async (_op: any, plan: any) => ({ removed: plan.remove, kept: [] })),
    planCloudCleanup: vi.fn(),
    executeCloudCleanup: vi.fn(),
  });

  it.each([false, true])("Push removes cloud-only files only if ticked (%s)", async (tickIt) => {
    const fake = engine();
    const prepared = preparePush(document, fake, general);
    await tick();
    expect(byId("zotcloud-confirm").textContent).toMatch(/Cloud item[^]*only-there\.pdf/);
    const box = byId<HTMLInputElement>("zotcloud-confirm-option");
    expect(box.checked).toBe(false);
    if (tickIt) box.click();
    byId("zotcloud-confirm-accept").click();
    await (await prepared)!();
    const plan = await fake.planPush.mock.results[0].value;
    expect(fake.pushToCloud).toHaveBeenCalledWith(tickIt ? { plan, deleteAttachments: true } : { plan });
  });

  it("a blocked push asks nothing; a cancelled one runs nothing", async () => {
    const fake = engine();
    fake.planPush.mockResolvedValueOnce({ blockers: ["busy"] } as any);
    await expect(preparePush(document, fake, general)).rejects.toThrow("busy");
    const prepared = preparePush(document, fake, general);
    await tick();
    byId("zotcloud-confirm-cancel").click();
    expect(await prepared).toBeNull();
  });

  let again: { push: any; delete: any };
  async function render(fake: unknown) {
    again = { push: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    document.body.innerHTML = '<div id="root"></div>';
    appendFileActions(byId<HTMLElement>("root"), document, fake, (label) => {
      const button = document.createElement("button");
      button.textContent = label;
      return button;
    }, again);
    await tick();
  }

  it("lists missing files with reasons and recovers the selected ones", async () => {
    const fake = engine();
    await render(fake);
    byId("zotcloud-missing-show").click();
    await tick();
    expect(document.body.textContent).toContain("One (1.pdf): removed from this computer");
    expect(document.body.textContent).toContain("download failed; HTTP 500; not in the cloud");
    const boxes = document.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    expect([boxes[0].disabled, boxes[1].disabled]).toEqual([false, true]);
    boxes[0].click();
    byId("zotcloud-missing-recover").click();
    await tick();
    expect(fake.recoverMissingFiles).toHaveBeenCalledWith(["1"]);
    expect(byId("zotcloud-files-status").textContent).toBe("Downloaded 1 of 1 files.");
  });

  const actions = (name: string) => document.querySelectorAll<HTMLButtonElement>(`[data-action=${name}]`);

  it("never resumes: Push and Delete are done again from scratch (U-06)", async () => {
    const fake = engine();
    await render(fake);
    expect([...actions("again")].map(b => b.textContent)).toEqual(["Push again", "Delete again"]);
    for (const b of actions("again")) { b.click(); await tick(); }
    expect(again.push).toHaveBeenCalledTimes(1);
    expect(again.delete).toHaveBeenCalledTimes(1);
    expect(fake.resumeOperation).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/clean ?up cloud|remove unused/i);
    expect(fake.planCloudCleanup).not.toHaveBeenCalled();
    expect(fake.executeCloudCleanup).not.toHaveBeenCalled();
  });

  it("abandoning an unfinished push lists what goes, and waits for a yes (U-08, U-09)", async () => {
    const fake = engine();
    await render(fake);
    actions("abandon")[0].click();
    await tick();
    expect(byId("zotcloud-confirm").textContent).toContain("/Z/half.json");
    byId("zotcloud-confirm-cancel").click();
    await tick();
    expect(fake.abandonOperation).not.toHaveBeenCalled();
    actions("abandon")[0].click();
    await tick();
    byId("zotcloud-confirm-accept").click();
    await tick();
    expect(fake.abandonOperation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "push" }), { remove: ["/Z/half.json"], kept: [] });
    actions("abandon")[1].click(); // a delete: forgetting it removes nothing
    await tick();
    expect(byId("zotcloud-confirm")).toBeNull();
    expect(fake.abandonOperation).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "delete" }), { remove: [], kept: [] });
  });

  it("shows nothing when the engine has no such calls", async () => {
    await render({});
    expect(byId("zotcloud-files")).toBeNull();
  });

  it("cancels one transfer, with a button that survives progress updates", () => {
    const cancelFile = vi.fn();
    const monitor = transferMonitor as any;
    const state = transferMonitor.getState();
    let percent = 10;
    let notify = () => {};
    const spies = [
      vi.spyOn(transferMonitor, "getState").mockImplementation(() =>
        ({ ...state, active: [{ id: 7, name: "a.pdf", percent, cancellable: true }] }) as any),
      vi.spyOn(transferMonitor, "subscribe").mockImplementation((listener: any) => { notify = listener; return () => {}; }),
    ];
    monitor.cancelFile = cancelFile;
    const page = readFileSync(join(__dirname, "../../addon/chrome/content/progress.xhtml"), "utf8");
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = page.slice(page.indexOf("<body>") + 6, page.indexOf("<script"));
    Z.ZotCloud = { syncEngine: {} };
    vi.useFakeTimers();
    initProgressWindow({ document: doc, addEventListener: () => {} } as any);
    const button = doc.querySelector<HTMLButtonElement>("#active button")!;
    percent = 60;
    notify();
    expect(doc.querySelector("#active button")).toBe(button);
    expect(doc.getElementById("active")!.textContent).toContain("a.pdf (60%)");
    button.click();
    expect(cancelFile).toHaveBeenCalledWith(7);
    vi.useRealTimers();
    delete monitor.cancelFile;
    spies.forEach(spy => spy.mockRestore());
  });
});

// Last: shutting an engine down closes what a later upload would need.
describe("attachment size limit at startup (U-01)", () => {
  it("startup settles it from the saved connection, before anything syncs", async () => {
    set("providers", JSON.stringify([{ key: "webdav", type: "webdav", cloudFolder: "/Z", enabled: true }]));
    Z.getMainWindows = () => [];
    Z.ZotCloud = {};
    vi.resetModules(); // a fresh load: the earlier ones have been shut down
    const { onStartup, onShutdown } = await import("../../src/hooks");
    await onStartup();
    expect(prefs.get("extensions.zotcloud.maxAttachmentSize")).toBe(0);
    expect(texts()).not.toContain("100 MB");
    onShutdown();
  });
});
