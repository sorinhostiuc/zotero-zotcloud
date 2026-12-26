import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The real SyncEngine against an in-memory cloud, disk and download queue. */
const bytes = (text: string) => new TextEncoder().encode(text);
const json = (value: unknown) => bytes(JSON.stringify(value));
const parse = (data: Uint8Array) => JSON.parse(new TextDecoder().decode(data));
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function createWorld() {
  vi.resetModules();
  const { SyncEngine } = await import("../../src/modules/core/sync-engine");
  const { StateManager } = await import("../../src/modules/core/state-manager");
  const { transferMonitor: monitor } = await import("../../src/modules/core/transfer-monitor");

  const prefs = new Map<string, any>([
    ["extensions.zotcloud.deviceId", "local"],
    ["extensions.zotcloud.syncAttachments", true],
  ]);
  const disk = new Map<string, Uint8Array>();
  const items = new Map<string, any>();
  const queue = new Map<string, any>();
  const cloud = new Map<string, Uint8Array>();
  const path = (key: string) => `/data/storage/${key}/${key}.pdf`;

  const addItem = (key: string, content?: string) => {
    const item: any = {
      key, id: key, libraryID: 1, itemTypeID: 1,
      isAttachment: () => true, isNote: () => false,
      getField: () => key, getDisplayTitle: () => key,
      getCreators: () => [], getTags: () => [], getCollections: () => [],
      attachmentLinkMode: 0, attachmentContentType: "application/pdf", attachmentFilename: `${key}.pdf`,
      getFilePathAsync: async () => path(key),
      loadPrimaryData: async () => {}, fromJSON() {}, saveTx: async () => {},
    };
    items.set(key, item);
    if (content) disk.set(path(key), bytes(content));
  };

  const Z = Zotero as any;
  Z.Prefs.get = (key: string) => prefs.get(key);
  Z.Prefs.set = (key: string, value: any) => prefs.set(key, value);
  Z.logError = () => {};
  Z.Libraries = { userLibraryID: 1 };
  Z.DataDirectory = { dir: "/data" };
  Z.Attachments = { LINK_MODE_LINKED_FILE: 2, LINK_MODE_LINKED_URL: 3, linkModeToName: () => "imported_file" };
  Z.Items = {
    getAll: async () => [...items.values()],
    get: () => null,
    getByLibraryAndKey: (_: number, key: string) => items.get(key) || false,
  };
  Z.Collections = { getByLibrary: () => [], get: () => null, getByLibraryAndKey: () => false };
  Z.DB = {
    executeTransaction: async (fn: any) => fn(),
    queryAsync: async (sql: string, p: any[] = []) => {
      if (!sql.includes("zotcloudPendingDownloads")) return [];
      if (/^\s*INSERT/.test(sql)) {
        queue.set(p[2], { provider: p[0], libraryID: p[1], itemKey: p[2], hash: p[3], attempts: 0, lastError: null });
      } else if (/^\s*DELETE/.test(sql)) queue.delete(p[2]);
      else if (/^\s*UPDATE/.test(sql)) Object.assign(queue.get(p[4]), { lastError: p[1] });
      else if (/SELECT hash/.test(sql)) return queue.has(p[2]) ? [queue.get(p[2])] : [];
      else if (/lastError IS NOT NULL/.test(sql)) return [...queue.values()].filter(row => row.lastError);
      else if (/SELECT \*/.test(sql)) return [...queue.values()];
      return [];
    },
  };
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: {
    randomUUID: () => Math.random().toString(36),
    subtle: { digest: async (_: any, data: Uint8Array) =>
      Uint8Array.from(createHash("sha256").update(data).digest()).buffer },
  } });
  (globalThis as any).PathUtils = { join: (...parts: string[]) => parts.join("/") };
  (globalThis as any).IOUtils = {
    exists: async (p: string) => disk.has(p),
    read: async (p: string) => disk.get(p)!.slice(),
    stat: async (p: string) => ({ size: disk.get(p)!.length }),
    makeDirectory: async () => {},
    write: async (p: string, data: Uint8Array) => { disk.set(p, data); },
  };

  const provider: any = {
    getName: () => "memory",
    download: async (p: string) => {
      if (!cloud.has(p)) throw new Error(`File not found: ${p}`);
      return cloud.get(p)!.slice().buffer;
    },
    upload: async (p: string, data: any) => {
      cloud.set(p, typeof data === "string" ? bytes(data) : new Uint8Array(data));
    },
    delete: async (p: string) => { cloud.delete(p); },
    mkdir: async () => {},
    list: async (p: string) => {
      const entries = new Map<string, any>();
      for (const key of cloud.keys()) {
        if (!key.startsWith(`${p}/`)) continue;
        const [name, ...rest] = key.slice(p.length + 1).split("/");
        entries.set(name, { name, path: `${p}/${name}`, isDirectory: rest.length > 0 });
      }
      return [...entries.values()];
    },
  };

  /** Files another device uploaded; owners[0] names the file. */
  const peerFiles = (...groups: string[][]) => {
    const files: any = {};
    for (const owners of groups) {
      const data = bytes(`peer ${owners[0]}`);
      cloud.set(`/Z/attachments/${owners[0]}.pdf`, data);
      files[sha(data)] = {
        originalName: `${owners[0]}.pdf`, size: data.length, extension: ".pdf",
        cloudPath: `attachments/${owners[0]}.pdf`, itemKey: owners[0], itemKeys: owners,
      };
    }
    cloud.set("/Z/attachments/_manifest.json", json({ files }));
    cloud.set("/Z/manifest.json", json({ vectorClock: { peer: 1 }, devices: { peer: {} } }));
  };

  const state = new StateManager();
  await state.init();
  const engine: any = new SyncEngine(state, { drainEvents: () => [], isSyncing: false } as any);
  engine.addProvider("webdav", provider, "/Z");

  return {
    engine, state, monitor, provider, cloud, disk, items, queue, addItem, peerFiles,
    /** Every published attachment hash must have its file in the cloud. */
    missingFromCloud: () => {
      const files = parse(cloud.get("/Z/attachments/_manifest.json")!).files;
      return [...cloud.keys()].filter(key => key.includes("/changelog/local/"))
        .flatMap(key => parse(cloud.get(key)!))
        .filter(event => !event.data.attachmentHash ||
          !cloud.has(`/Z/${files[event.data.attachmentHash]?.cloudPath}`))
        .map(event => event.entityKey);
    },
    localFiles: () => [...disk.keys()].filter(key => key.includes("/storage/")).map(key => key.split("/")[3]).sort(),
  };
}

let world: Awaited<ReturnType<typeof createWorld>>;
beforeEach(async () => { world = await createWorld(); });

describe("cancel never leaves the cloud incomplete", () => {
  it("cancel while Force Full Sync downloads: uploads still complete, downloads stay queued", async () => {
    world.addItem("LOCAL1", "one");
    world.addItem("LOCAL2", "two");
    world.addItem("PEER1");
    world.peerFiles(["PEER1"]);
    const download = world.provider.download;
    world.provider.download = async (p: string) => {
      if (p.endsWith("PEER1.pdf")) world.monitor.cancel();
      return download(p);
    };
    await world.engine.forceFullSync();
    expect(world.missingFromCloud().filter(key => key.startsWith("LOCAL"))).toEqual([]);
    expect([...world.queue.keys()]).toEqual(["PEER1"]);

    world.provider.download = download;
    await world.engine.syncNow({ manual: true });
    expect(world.localFiles()).toContain("PEER1");
  });

  // DESIGN contract 14: after stop() no request leaves the engine, even here.
  // With the delete-first push this leaves the cloud incomplete until the next
  // push; the upload-first push (contract 8) removes that window.
  it("plugin shutdown during Push local → Cloud sends nothing more and is not a success", async () => {
    for (const key of ["A1", "A2", "A3"]) world.addItem(key, key);
    const upload = world.provider.upload;
    let stopped = false;
    const after: string[] = [];
    world.provider.upload = async (p: string, data: any) => {
      if (stopped) after.push(p);
      await upload(p, data);
      if (p.endsWith(".pdf") && !stopped) {
        stopped = true;
        world.engine.stop();
        world.monitor.dispose();
      }
    };
    await expect(world.engine.pushToCloud()).rejects.toThrow();
    expect(after).toEqual([]);
    expect(world.engine.stopped).toBe(true);
    expect(world.localFiles()).toEqual(["A1", "A2", "A3"]);
  });

  it("plugin shutdown during Force Full Sync ends as cancelled, not as an error", async () => {
    for (const key of ["A1", "A2", "A3"]) world.addItem(key, key);
    const upload = world.provider.upload;
    const log = (globalThis as any).Zotero.log;
    world.provider.upload = async (p: string, data: any) => {
      await upload(p, data);
      if (p.endsWith(".pdf") && !world.engine.stopped) {
        world.engine.stop();
        log.mockClear(); // only what the shutdown itself reports matters
      }
    };
    await expect(world.engine.forceFullSync()).rejects.toMatchObject({ name: "TransferCancelledError" });
    expect(log.mock.calls.filter((call: any[]) => String(call[0]).includes("ERROR"))).toEqual([]);
  });
});

it("a second Push local → Cloud uploads the files again", async () => {
  for (const key of ["A1", "A2"]) world.addItem(key, key);
  await world.engine.pushToCloud();
  await world.engine.pushToCloud();
  expect(world.missingFromCloud()).toEqual([]);
  expect([...world.cloud.keys()].filter(key => key.endsWith(".pdf"))).toHaveLength(2);
});

describe("files that are already missing", () => {
  it("are found once after the upgrade, including second owners of a shared file", async () => {
    world.addItem("P1");
    world.addItem("P2");
    world.peerFiles(["P1", "P2"]);
    world.state.mergeClock({ peer: 1 });
    await world.engine.syncNow();
    expect(world.localFiles()).toEqual(["P1", "P2"]);

    world.disk.clear(); // removed on purpose later: not fetched again
    await world.engine.syncNow();
    expect(world.localFiles()).toEqual([]);
  });

  it("survive disconnecting and reconnecting the provider", async () => {
    world.queue.set("P1", { provider: "webdav", libraryID: 1, itemKey: "P1", hash: "x", attempts: 0, lastError: "500" });
    world.engine.removeProvider("webdav");
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(world.queue.size).toBe(1);
    expect(world.monitor.getState().failures).toEqual([]);
  });
});

it("a failure disappears when its item is deleted", async () => {
  const row = { provider: "webdav", libraryID: 1, itemKey: "GONE", hash: "x", attempts: 1, lastError: "500" };
  world.queue.set("GONE", row);
  world.peerFiles();
  await world.engine.showPendingFailures();
  expect(world.monitor.getState().failures).toHaveLength(1);
  await world.engine.syncNow({ manual: true, retryFailed: true });
  expect(world.monitor.getState().failures).toEqual([]);
  expect(world.queue.size).toBe(0);
});

it("a linked file on a disconnected disk keeps its path", async () => {
  world.addItem("P1");
  const item = world.items.get("P1");
  item.attachmentLinkMode = 2;
  item.attachmentPath = "/media/usb/P1.pdf";
  world.peerFiles(["P1"]);
  const hash = Object.keys(parse(world.cloud.get("/Z/attachments/_manifest.json")!).files)[0];
  await world.engine.syncNow();
  await world.engine.forceFullSync();
  world.queue.set("P1", { provider: "webdav", libraryID: 1, itemKey: "P1", hash, attempts: 0, lastError: null });
  await world.engine.syncNow();
  expect(item.attachmentPath).toBe("/media/usb/P1.pdf");
  expect(world.localFiles()).toEqual([]);
});

it("Push local → Cloud refuses to erase files that were not downloaded yet", async () => {
  world.addItem("LOCAL1", "one");
  world.addItem("P1");
  world.peerFiles(["P1"]);
  await expect(world.engine.pushToCloud()).rejects.toThrow("Refusing to push: 1 file");
  expect(world.cloud.has("/Z/attachments/P1.pdf")).toBe(true);
  await world.engine.syncNow({ manual: true });
  await world.engine.pushToCloud();
  expect(world.missingFromCloud()).toEqual([]);
});

it("a failed Delete cloud data does not wipe the manifest later", async () => {
  world.addItem("P1");
  world.peerFiles(["P1"]);
  await world.engine.syncNow();
  world.provider.delete = async () => { throw new Error("500"); };
  await world.engine.deleteAllCloudData();
  world.addItem("NEW", "new");
  await world.engine.getAttachmentSync().uploadAttachment(world.items.get("NEW"));
  expect(Object.keys(parse(world.cloud.get("/Z/attachments/_manifest.json")!).files)).toHaveLength(2);
});
