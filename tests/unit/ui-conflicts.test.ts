import { beforeEach, describe, expect, it, vi } from "vitest";
import { initConflictsWindow } from "../../src/modules/ui/conflicts-window";
import { initToolbar } from "../../src/modules/ui/toolbar";

const record = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Title ${id}`, status: "open", kind: "edit", canKeepBoth: true,
  local: { deviceId: "a", deviceName: "Laptop", date: 1700000000000 },
  remote: { deviceId: "b", deviceName: "Desktop", date: 0 },
  fields: [{ name: "f:title", label: "title", local: "mine", remote: "theirs" }],
  ...extra,
});
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
let engine: any;
const Z = () => (globalThis as any).Zotero;

beforeEach(() => {
  document.body.innerHTML = '<div id="status" tabindex="-1"></div><div id="conflicts"></div>';
  let open = [record("C1"), record("C2", { canKeepBoth: false, kind: "delete" })];
  let resolved: any[] = [];
  engine = {
    listConflicts: vi.fn(async (options: any = {}) => options.resolved ? resolved : open),
    resolveConflict: vi.fn(async (id: string, choice: string) => {
      resolved = [{ ...open.find(c => c.id === id)!, status: "resolved", resolution: choice, resolvedAt: 1 }];
      open = open.filter(c => c.id !== id);
    }),
    restoreFromConflict: vi.fn(async () => "undo"),
    listFileConflicts: vi.fn(async () => []),
    getConnections: () => [{}],
    getConnection: () => undefined,
    syncNow: vi.fn(),
  };
  const prefs = new Map<string, unknown>();
  Z().Prefs.get = (key: string) => prefs.get(key);
  Z().Prefs.set = (key: string, value: unknown) => { prefs.set(key, value); };
  Z().ZotCloud = { syncEngine: engine, stateManager: { conflictCount: 2, getDeviceName: () => "Laptop", getSyncState: () => ({ status: "conflict", provider: "webdav", lastSuccessfulSync: 0 }) } };
});

const buttons = (selector: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`));

describe("conflicts window", () => {
  it("shows both versions, devices and only the differing fields, and decides nothing by itself", async () => {
    initConflictsWindow(window);
    await tick();
    const card = document.querySelector('[data-conflict="C1"]')!;
    for (const text of ["Title C1", "This computer (Laptop)", "Cloud (Desktop)", "mine", "theirs", "date not recorded"]) {
      expect(card.textContent).toContain(text);
    }
    expect(card.querySelectorAll("tr")).toHaveLength(3); // header, dates, one field
    expect(buttons('[data-conflict="C1"]').map(b => b.dataset.choice)).toEqual(["local", "remote", "both"]);
    expect(buttons('[data-conflict="C2"]').map(b => b.dataset.choice)).toEqual(["local", "remote"]);
    expect(engine.resolveConflict).not.toHaveBeenCalled();
    expect(engine.restoreFromConflict).not.toHaveBeenCalled();
  });

  it("resolves on a click, then offers Restore", async () => {
    initConflictsWindow(window);
    await tick();
    buttons('[data-conflict="C1"]')[1].click();
    await tick();
    expect(engine.resolveConflict).toHaveBeenCalledWith("C1", "remote");
    expect(document.querySelector('[data-conflict="C1"]')).toBeNull();
    buttons('[data-decided="C1"]')[0].click();
    await tick();
    expect(engine.restoreFromConflict).toHaveBeenCalledWith("C1");
    expect(document.getElementById("status")!.textContent).toBe("Restored.");
  });

  it("shows the record of a Restore as before and after, not as two devices", async () => {
    engine.listConflicts = vi.fn(async (options: any = {}) =>
      options.resolved ? [record("R1", { status: "resolved", resolution: "restored" })] : []);
    initConflictsWindow(window);
    await tick();
    const card = document.querySelector('[data-decided="R1"]')!;
    expect(card.textContent).toContain("Before Restore");
    expect(card.textContent).not.toContain("Desktop");
  });

  it("says why a choice failed", async () => {
    engine.resolveConflict.mockRejectedValue(new Error("This library is read-only"));
    initConflictsWindow(window);
    await tick();
    buttons('[data-conflict="C1"]')[0].click();
    await tick();
    expect(document.getElementById("status")!.textContent).toContain("read-only");
    expect(buttons('[data-conflict="C1"]')[0].disabled).toBe(false);
  });

  it("keeps a file conflict's replaced version, and Restore adds it again", async () => {
    const add = vi.fn();
    const item = { getDisplayTitle: () => "Paper.pdf", getFilePathAsync: async () => false };
    Z().Items.getByLibraryAndKey = () => item;
    let files = [{ id: "F1", connection: "webdav", libraryID: 1, itemKey: "K", localHash: "here", remoteHash: "there", createdAt: 1 }];
    engine.listFileConflicts = vi.fn(async () => files);
    engine.resolveFileConflict = vi.fn(async () => { files = []; });
    engine.getConnection = () => ({ provider: { getName: () => "WebDAV" }, attachmentSync: { addAsSeparateItem: add } });
    initConflictsWindow(window);
    await tick();
    buttons('[data-conflict="F1"]')[0].click(); // keep this computer's file
    await tick();
    expect(engine.resolveFileConflict).toHaveBeenCalledWith("F1", "local");
    buttons('[data-decided="F1"]')[0].click();
    await tick();
    expect(add).toHaveBeenCalledWith(item, "there");
    expect(buttons('[data-decided="F1"]')).toHaveLength(0);
  });
});

describe("conflict count in the toolbar", () => {
  it("shows only a number and opens nothing by itself", async () => {
    document.body.innerHTML = '<div class="zotero-items-toolbar"></div>';
    const openDialog = vi.fn(() => ({ closed: false, focus: () => {} }));
    Z().getMainWindow = () => ({ openDialog });
    const stop = initToolbar(window);
    await tick();
    const count = document.querySelector<HTMLButtonElement>(".zotcloud-conflicts")!;
    expect(count.hidden).toBe(false);
    expect(count.textContent).toContain("2");
    expect(openDialog).not.toHaveBeenCalled();
    count.click();
    expect(openDialog).toHaveBeenCalledTimes(1);
    stop();
  });
});
