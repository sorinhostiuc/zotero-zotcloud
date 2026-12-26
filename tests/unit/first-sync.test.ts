import { beforeEach, describe, expect, it, vi } from "vitest";
import { freshProfile, P, prefs } from "./credential-helpers";

beforeEach(async () => {
  freshProfile();
  vi.restoreAllMocks();
  const { ChangeLog } = await import("../../src/modules/core/change-log");
  vi.spyOn(ChangeLog, "init").mockResolvedValue();
  vi.spyOn(ChangeLog, "unsyncedCount").mockResolvedValue(0);
  vi.spyOn(ChangeLog, "markSyncedBefore").mockResolvedValue();
});

async function engine() {
  const { SyncEngine } = await import("../../src/modules/core/sync-engine");
  const state = { deviceId: "d", mergeClock: vi.fn() } as any;
  const e = new SyncEngine(state, { drainEvents: () => [] } as any) as any;
  e.showPendingFailures = async () => {};
  const provider = {
    getName: () => "t",
    download: vi.fn(async (): Promise<ArrayBuffer> => { throw new Error("File not found: manifest"); }),
    list: vi.fn(async () => []),
    mkdir: vi.fn(),
  };
  e.addProvider("webdav", provider, "/ZotCloud");
  e.firstDeviceSetup = vi.fn(async () => {});
  e.pushSince = vi.fn(async () => 0);
  e.pull = vi.fn(async () => {});
  e.queueFilesMissedEarlier = async () => {};
  e.drainDownloads = async () => ({ failed: 0, total: 0 });
  return { e, provider };
}

async function failedConnect() {
  const made = await engine();
  made.e.firstDeviceSetup = vi.fn(async () => { throw new Error("manifest upload failed"); });
  await expect(made.e.initialSyncForConnection("webdav")).rejects.toThrow("manifest upload failed");
  made.e.firstDeviceSetup = vi.fn(async () => {});
  return made;
}

describe("a failed first sync (C-04)", () => {
  it("is run again by the normal sync, then not any more", async () => {
    const { e } = await failedConnect();
    await e.syncNow();
    expect(e.firstDeviceSetup).toHaveBeenCalledTimes(1);
    expect(e.pushSince).not.toHaveBeenCalled();
    await e.syncNow();
    expect(e.firstDeviceSetup).toHaveBeenCalledTimes(1);
    expect(e.pushSince).toHaveBeenCalledTimes(1);
  });

  it("is still pending after a restart", async () => {
    await failedConnect();
    vi.resetModules();
    const { ChangeLog } = await import("../../src/modules/core/change-log");
    vi.spyOn(ChangeLog, "init").mockResolvedValue();
    vi.spyOn(ChangeLog, "unsyncedCount").mockResolvedValue(0);
    const { e } = await engine();
    await e.syncNow();
    expect(e.firstDeviceSetup).toHaveBeenCalled();
  });

  it("does not take a read error for an empty folder", async () => {
    const { e, provider } = await failedConnect();
    provider.download.mockRejectedValue(new Error("503 busy"));
    await e.syncNow();
    expect(e.firstDeviceSetup).not.toHaveBeenCalled();
    expect(prefs.get(P + "firstSyncPending")).toBe("webdav");
  });

  it("is not started twice while it is running", async () => {
    const { e } = await engine();
    let finish!: () => void;
    e.firstDeviceSetup = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = e.initialSyncForConnection("webdav");
    await vi.waitFor(() => expect(e.firstDeviceSetup).toHaveBeenCalled());
    await e.syncNow();
    expect(e.firstDeviceSetup).toHaveBeenCalledTimes(1);
    finish();
    await first;
  });

  it("is done once the other device's data is in, even if a file download fails", async () => {
    const { e, provider } = await engine();
    provider.download.mockImplementation(async (...args: any[]) => {
      if (String(args[0]).endsWith("/manifest.json") && !String(args[0]).includes("attachments")) {
        return new TextEncoder().encode(JSON.stringify({ devices: { peer: {} } })).buffer;
      }
      if (String(args[0]).endsWith("/encryption.json")) throw new Error(`File not found: ${args[0]}`);
      throw new Error("1/1 attachments could not be downloaded");
    });
    e.attachmentSync = {};
    e.connections[0].attachmentSync = {};
    await expect(e.initialSyncForConnection("webdav")).rejects.toThrow("could not be downloaded");
    expect(prefs.get(P + "firstSyncPending")).toBe("");
  });

  it("is forgotten on Disconnect", async () => {
    const { e } = await failedConnect();
    e.removeProvider("webdav");
    expect(prefs.get(P + "firstSyncPending")).toBe("");
  });
});
