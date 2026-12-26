import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncEngine } from "../../src/modules/core/sync-engine";
import { Replica } from "../../src/modules/core/replica";
import { transferMonitor } from "../../src/modules/core/transfer-monitor";
import { initPreferences } from "../../src/modules/ui/preferences";
import { actionOutcome } from "../../src/modules/ui/outcome";
import { getPref, PREF_DEFAULTS, takeNewlyDefaultedOptions } from "../../src/modules/utils/prefs";
import { retireInstance } from "../../src/modules/utils/lifecycle";

const Z = (globalThis as any).Zotero;
let prefs: Map<string, any>;
const set = (name: string, value: any) => prefs.set(`extensions.zotcloud.${name}`, value);

beforeEach(() => {
  prefs = new Map();
  Z.Prefs.get = vi.fn((key: string) => prefs.get(key));
  Z.Prefs.set = vi.fn((key: string, value: any) => { prefs.set(key, value); });
});
afterEach(() => {
  vi.useRealTimers();
  Z.Prefs.get = vi.fn().mockReturnValue("");
  Z.Prefs.set = vi.fn();
});

describe("preferences (E-01)", () => {
  it("gives the documented default for a missing value and keeps false and 0", () => {
    expect(getPref("syncAttachments")).toBe(true);
    expect(getPref("syncInterval")).toBe(300000);
    set("syncAttachments", false);
    set("syncInterval", 0);
    set("maxAttachmentSize", 0);
    expect(getPref("syncAttachments")).toBe(false);
    expect(getPref("syncInterval")).toBe(0);
    expect(getPref("maxAttachmentSize")).toBe(0);
  });

  it("has the same defaults as addon/prefs.js", () => {
    const file = readFileSync(join(__dirname, "../../addon/prefs.js"), "utf8");
    const table: Record<string, unknown> = {};
    for (const [, name, value] of file.matchAll(/pref\("extensions\.zotcloud\.([\w.]+)", (.*)\);/g)) {
      table[name] = JSON.parse(value);
    }
    expect(PREF_DEFAULTS).toEqual(table);
  });

  it("announces newly applied defaults once, and only to a connected profile", () => {
    set("syncOnStartup", false);
    expect(takeNewlyDefaultedOptions(true)).toEqual(
      ["syncAttachments", "syncStandaloneNotes", "syncChildNotes", "syncAnnotations",
        "syncOnChange", "syncInterval"]);
    expect(takeNewlyDefaultedOptions(true)).toEqual([]);
    prefs.clear();
    expect(takeNewlyDefaultedOptions(false)).toEqual([]);
    expect(takeNewlyDefaultedOptions(true)).toEqual([]);
  });
});

function engine() {
  const state = { deviceId: "d", status: "idle" } as any;
  return new SyncEngine(state, new Replica(state));
}

describe("timers and stopping (E-13, F-09)", () => {
  it("'Manual only' starts no timer and ends a running one at once", () => {
    vi.useFakeTimers();
    const sync = engine();
    const run = vi.spyOn(sync, "syncNow").mockResolvedValue();
    set("syncInterval", 60000);
    sync.startPeriodicSync();
    vi.advanceTimersByTime(61000);
    expect(run).toHaveBeenCalledTimes(1);
    set("syncInterval", 0);
    sync.startPeriodicSync();
    vi.advanceTimersByTime(3600000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("no provider request is possible after stop()", async () => {
    const calls: string[] = [];
    const provider: any = {
      getName: () => "p",
      disconnect: async () => {},
      upload: async () => { calls.push("upload"); },
      list: async () => { calls.push("list"); return []; },
    };
    const sync = engine();
    sync.addProvider("webdav", provider, "/ZotCloud");
    const held = sync.getConnection("webdav")!;
    sync.stop();
    await expect(held.provider.upload("a", "b")).rejects.toThrow("cancelled");
    await expect(provider.list("a")).rejects.toThrow("cancelled");
    expect(calls).toEqual([]);
    expect(sync.stopped).toBe(true);
  });
});

it("an older instance left at Zotero.ZotCloud is made harmless (E-09)", async () => {
  // The shape 0.1.11 leaves behind: a pending debounce, a timer, a transfer.
  const calls: string[] = [];
  const provider: any = { upload: async () => { calls.push("upload"); } };
  const old: any = {
    syncNow: async () => { calls.push("syncNow"); },
    stop: vi.fn(),
    saveConnectionState: () => { calls.push("save"); },
    connections: [{ provider }],
    provider,
  };
  const debounced = () => old.syncNow();
  const hooks = { onShutdown: vi.fn() };
  retireInstance({ syncEngine: old, hooks });
  await debounced();
  old.saveConnectionState();
  await expect(provider.upload()).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(hooks.onShutdown).toHaveBeenCalled();
  expect(old.stop).toHaveBeenCalled();
});

describe("settings window", () => {
  let actions: Record<string, ReturnType<typeof vi.fn>>;
  let disconnect: ReturnType<typeof vi.fn>;

  function render(more: Record<string, unknown> = {}) {
    actions = {
      pushToCloud: vi.fn(async () => "Pushed"),
      pullFromCloud: vi.fn(async () => "Pulled"),
      deleteAllCloudData: vi.fn(async () => {}),
      planPush: vi.fn(async () => ({ connections: [], blockers: [],
        replaces: { changelogs: 1, snapshots: 1, itemsOnlyInCloud: ["Cloud item"] },
        attachmentsOnlyInCloud: [{ name: "cloud-only.pdf" }] })),
      planDeleteCloudData: vi.fn(async () => ({ blockers: [],
        connections: [{ remove: ["/Z/manifest.json"], foreign: ["/Z/mine.txt"] }] })),
      removeProvider: vi.fn(),
    };
    disconnect = vi.fn(async () => {});
    const connection = {
      key: "webdav", cloudFolder: "/Mine", enabled: true, lastSyncedTimestamp: 0,
      provider: { getName: () => "WebDAV", damagedLists: [], disconnect, download: async () => { throw new Error("x"); } },
    };
    Z.Libraries = { userLibraryID: 1 };
    Z.ZotCloud = {
      syncEngine: {
        ...actions,
        ...more,
        getConnections: () => [connection],
        damagedFiles: () => [],
        getProvider: () => connection.provider,
        startPeriodicSync: vi.fn(),
        stopPeriodicSync: vi.fn(),
      },
      stateManager: { deviceId: "d", getDeviceName: () => "lab", getSyncState: () => ({}) },
    };
    document.body.innerHTML = '<div id="zotcloud-settings-root"></div>';
    initPreferences(document);
  }

  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const button = (text: string) => Array.from(document.querySelectorAll("button"))
    .find(b => b.textContent === text) as HTMLButtonElement;

  it.each([
    ["Push local → Cloud", () => actions.pushToCloud],
    ["Pull Cloud → Local", () => actions.pullFromCloud],
    ["Delete cloud data", () => actions.deleteAllCloudData],
    ["Disconnect", () => disconnect],
  ])("%s asks first, and Cancel does nothing (E-03)", async (label, action) => {
    render();
    button(label).click();
    await tick();
    const dialog = document.getElementById("zotcloud-confirm")!;
    expect(dialog.textContent).toContain("/Mine");
    const cancel = dialog.querySelector("#zotcloud-confirm-cancel")!;
    expect(cancel.hasAttribute("autofocus")).toBe(true);
    (cancel as HTMLButtonElement).click();
    await tick();
    expect(action()).not.toHaveBeenCalled();

    button(label).click();
    await tick();
    (document.getElementById("zotcloud-confirm-accept") as HTMLButtonElement).click();
    await tick();
    expect(action()).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Push again", "Push the local library to the cloud?", () => actions.pushToCloud],
    ["Delete again", "Delete cloud data?", () => actions.deleteAllCloudData],
  ])("'%s' on an interrupted operation asks anew and shows a failure as one (U-06, U-10)", async (label, title, action) => {
    const kind = label === "Push again" ? "push" : "delete";
    const resume = vi.fn();
    render({
      listInterruptedOperations: async () => [
        { kind, phase: "removing", connection: "webdav", startedAt: 0, data: { created: [] } }],
      resumeOperation: resume,
    });
    await tick();
    button(label).click();
    await tick();
    expect(document.getElementById("zotcloud-confirm")!.textContent).toContain(title);
    (document.getElementById("zotcloud-confirm-cancel") as HTMLButtonElement).click();
    await tick();
    expect(action()).not.toHaveBeenCalled();

    action().mockResolvedValue("Done (errors: webdav: 1 file stays)");
    button(label).click();
    await tick();
    (document.getElementById("zotcloud-confirm-accept") as HTMLButtonElement).click();
    await tick();
    const status = document.getElementById("zotcloud-action-status")!;
    expect(status.textContent).toContain("\u2717");
    expect(status.style.color).toBe("rgb(163, 45, 45)");
    expect(resume).not.toHaveBeenCalled();
  });

  it("Push and Delete show their exact lists and run exactly that plan", async () => {
    render();
    button("Push local → Cloud").click();
    await tick();
    expect(document.getElementById("zotcloud-confirm")!.textContent).toMatch(/Cloud item[^]*cloud-only\.pdf/);
    (document.getElementById("zotcloud-confirm-accept") as HTMLButtonElement).click();
    await tick();
    expect(actions.pushToCloud).toHaveBeenCalledWith({ plan: await actions.planPush.mock.results[0].value });
    button("Delete cloud data").click();
    await tick();
    expect(document.getElementById("zotcloud-confirm")!.textContent).toMatch(/manifest\.json[^]*mine\.txt/);
    (document.getElementById("zotcloud-confirm-accept") as HTMLButtonElement).click();
    await tick();
    expect(actions.deleteAllCloudData)
      .toHaveBeenCalledWith(await actions.planDeleteCloudData.mock.results[0].value);
  });

  it("a push that is refused shows why and asks nothing", async () => {
    render();
    actions.planPush.mockResolvedValue({ blockers: ["busy now"] });
    button("Push local → Cloud").click();
    await tick();
    expect(document.getElementById("zotcloud-confirm")).toBeNull();
    expect(document.getElementById("zotcloud-action-status")!.textContent).toContain("busy now");
    expect(actions.pushToCloud).not.toHaveBeenCalled();
  });

  it("the option that encrypted nothing is gone, with a hint where encryption is chosen", () => {
    set("encryptData", true);
    render();
    expect(document.getElementById("zotcloud-option-encryptData")).toBeNull();
    expect(document.getElementById("zotcloud-encryption-note")!.textContent).toBe("zotcloud-enc-option-note");
    expect(getPref("encryptData")).toBe(true); // still to be decided, on the card of the connection
  });

  it("shows the stored 'Manual only' and 'No limit' and the defaults (E-13)", () => {
    set("syncInterval", 0);
    set("maxAttachmentSize", 0);
    render();
    const shown = Array.from(document.querySelectorAll('[role="combobox"]'), e => e.textContent);
    expect(shown.join()).toContain("Manual only");
    expect(shown.join()).toContain("No limit");
    expect((document.getElementById("zotcloud-option-syncAttachments") as HTMLInputElement).checked).toBe(true);
  });

  it("dropdowns work from the keyboard (E-18)", () => {
    render();
    const toggle = Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]'))
      .find(e => e.textContent!.includes("5 minutes"))!;
    expect(toggle.getAttribute("tabindex")).toBe("0");
    const key = (target: Element, name: string) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
    key(toggle, "Enter");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    key(document.activeElement!, "ArrowDown");
    key(document.activeElement!, "Enter");
    expect(getPref("syncInterval")).toBe(900000);
  });
});

it("a summary with errors or failed files is not success (E-15)", () => {
  expect(actionOutcome("Force-synced 1 provider(s)").ok).toBe(true);
  expect(actionOutcome("Force-synced 1 provider(s) (errors: webdav: 507)").ok).toBe(false);
  transferMonitor.setFailure("k", "a.pdf: 507");
  const outcome = actionOutcome("Force-synced 1 provider(s)");
  transferMonitor.clearFailure("k");
  expect(outcome.ok).toBe(false);
  expect(outcome.text).toContain("1 file failed");
});
