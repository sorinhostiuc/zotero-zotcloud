import { beforeEach, describe, expect, it, vi } from "vitest";
import { SyncEngine } from "../../src/modules/core/sync-engine";
import { StateManager } from "../../src/modules/core/state-manager";
import { ChangeLog } from "../../src/modules/core/change-log";
import { NotFoundError } from "../../src/modules/utils/errors";

/** Every provider now says NotFoundError for a folder that does not exist. */
function cloud(files: Record<string, any>) {
  return {
    getName: () => "test",
    download: async (path: string) => {
      if (!(path in files)) throw new NotFoundError(path);
      return new TextEncoder().encode(JSON.stringify(files[path])).buffer;
    },
    list: async (path: string) => {
      const found = Object.keys(files).filter(p => p.startsWith(path + "/") && !p.slice(path.length + 1).includes("/"));
      if (!found.length) throw new NotFoundError(path);
      return found.map(p => ({ name: p.split("/").pop()!, path: p, isDirectory: false }));
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(ChangeLog, "getUnsynced").mockResolvedValue([]);
});

async function engineFor(provider: any) {
  const state = new StateManager();
  await state.init();
  const engine = new SyncEngine(state, { drainEvents: () => [] } as any) as any;
  engine.addProvider("test", provider, "/ZotCloud");
  return engine;
}

describe("a manifest naming a device without a changelog folder (G-01)", () => {
  it("still applies the other devices' changes", async () => {
    const batch = [{ id: "e", deviceId: "peer", timestamp: 5, vectorClock: { peer: 1 }, type: "add",
      entityType: "item", entityKey: "K", libraryID: 1, data: {} }];
    const engine = await engineFor(cloud({
      "/ZotCloud/manifest.json": { vectorClock: { ghost: 3, peer: 1 }, devices: {} },
      "/ZotCloud/changelog/peer/5-a.json": batch,
      // no snapshots folder either
    }));
    const apply = vi.spyOn(engine, "applyRemoteEvent").mockResolvedValue(true);
    await engine.pull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("does not treat another listing failure as an empty folder", async () => {
    const provider = cloud({ "/ZotCloud/manifest.json": { vectorClock: { ghost: 3 }, devices: {} } });
    provider.list = async () => { throw new Error("503"); };
    const engine = await engineFor(provider);
    await expect(engine.pull()).rejects.toThrow("503");
  });
});
