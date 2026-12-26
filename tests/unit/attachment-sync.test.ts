import { ENCRYPTED } from "./sealed-world";
import { describe, it, expect } from "vitest";
import { Cloud, createClient, FOLDER, LIST } from "./file-world";

const hash = "a".repeat(64);
const entry = (overrides: any) => ({
  originalName: "f.pdf", size: 4, uploadedBy: "d", uploadedAt: "",
  extension: ".pdf", cloudPath: "attachments/f.pdf", ...overrides,
});

async function world(files: any) {
  const cloud = new Cloud();
  cloud.put(LIST, JSON.stringify({ files }));
  cloud.put(`${FOLDER}/attachments/f.pdf`, "data");
  const client = await createClient(cloud, "d");
  return { cloud, sync: client.engine.getAttachmentSync() };
}

describe("erasing an item is owner-aware and keeps the cloud file", () => {
  it("leaves the entry in use while another item owns the same content", async () => {
    const { cloud, sync } = await world({ [hash]: entry({ itemKey: "A", itemKeys: ["A", "B"] }) });
    expect(await sync.markRemoved(["A"])).toBe(0);
    expect(cloud.manifest().files[hash]).toMatchObject({ itemKey: "B", itemKeys: ["B"] });
    expect(cloud.manifest().files[hash].removedAt).toBeUndefined();
  });

  it("marks the entry when the last owner is gone, also a legacy single-owner one", async () => {
    for (const owners of [{ itemKey: "B", itemKeys: ["B"] }, { itemKey: "B" }]) {
      const { cloud, sync } = await world({ [hash]: entry(owners) });
      expect(await sync.markRemoved(["B"])).toBe(1);
      expect(cloud.manifest().files[hash]).toMatchObject({ removedBy: "d", cloudPath: "attachments/f.pdf" });
      expect(cloud.paths("f.pdf")).toHaveLength(1);
      expect(cloud.log.filter(l => l.startsWith("DELETE"))).toEqual([]);
    }
  });

  it("changes nothing when the manifest cannot be read", async () => {
    const { cloud, sync } = await world({ [hash]: entry({ itemKeys: ["A"] }) });
    cloud.fault = ({ op }) => { if (op === "GET") throw new Error("HTTP 503"); };
    await expect(sync.markRemoved(["A"])).rejects.toThrow("503");
    expect(cloud.manifest().files[hash].itemKeys).toEqual(["A"]);
  });
});

describe("reorganize", () => {
  it.skipIf(ENCRYPTED)("E-14: reports files it could not move and loses none", async () => {
    const { cloud, sync } = await world({ [hash]: entry({ itemKeys: ["A"] }) });
    const client = await createClient(cloud, "d");
    client.add("A", "data");
    cloud.fault = ({ op, path }) => {
      if (op === "COPY" || (op === "PUT" && path.endsWith(".pdf"))) throw new Error("HTTP 500");
    };
    await expect(client.engine.getAttachmentSync().reorganizeAttachments()).rejects.toThrow();
    expect(cloud.paths("f.pdf")).toHaveLength(1);
    expect(cloud.manifest().files[hash]).toMatchObject({ cloudPath: "attachments/f.pdf" });
    expect(cloud.manifest().files[hash].movingTo).toBeTruthy(); // to be tried again
    void sync;
  });

  it.skipIf(ENCRYPTED)("G-22: waits until Zotero has loaded the library, and tells of items it cannot read", async () => {
    const { sha } = await import("./file-world");
    const { cloud } = await world({});
    cloud.put(LIST, JSON.stringify({ files: { [sha("data")]: entry({ itemKeys: ["A"] }) } }));
    const client = await createClient(cloud, "d");
    const item = client.add("A", "data");
    let loaded = false, broken = false;
    const getField = item.getField;
    item.getField = (name: string) => {
      if (!loaded || broken) throw Object.assign(new Error("'itemData' not loaded"), { name: "UnloadedDataException" });
      return getField(name);
    };
    client.use();
    (globalThis as any).Zotero.Libraries.get = () => ({ name: "My Library", waitForDataLoad: async () => { loaded = true; } });
    const before = cloud.manifest().files[sha("data")].cloudPath;
    broken = true;
    await expect(client.engine.getAttachmentSync().reorganizeAttachments()).rejects.toThrow();
    expect(cloud.manifest().files[sha("data")].cloudPath).toBe(before);
    broken = loaded = false;
    expect(await client.engine.getAttachmentSync().reorganizeAttachments()).toBe(1);
  });

  it("moves files, and one interrupted between copy and manifest is still found", async () => {
    const { cloud } = await world({});
    const { sha } = await import("./file-world");
    cloud.put(LIST, JSON.stringify({ files: { [sha("data")]: entry({ itemKeys: ["A"] }) } }));
    let client = await createClient(cloud, "d");
    client.add("A", "data");
    cloud.fault = ({ op }) => {
      if (op === "COPY") return () => { client.kill(); throw new Error("killed"); };
    };
    await client.engine.getAttachmentSync().reorganizeAttachments().catch(() => {});
    cloud.fault = () => {};
    expect(cloud.paths("f.pdf")).toHaveLength(1); // stays until the list names the new one

    cloud.put(`${FOLDER}/manifest.json`, JSON.stringify({ devices: {}, vectorClock: {} }));
    const other = await createClient(cloud, "other");
    other.add("A");
    await other.engine.forceFullSync();
    expect(other.file("A")).toBe("data");

    client = await client.restart();
    await client.engine.getAttachmentSync().reorganizeAttachments();
    const { cloudPath, movingTo } = cloud.manifest().files[sha("data")];
    expect(movingTo).toBeUndefined();
    expect(cloud.files.has(`${FOLDER}/${cloudPath}`)).toBe(true);
  });
});

describe("G-11: names written by 0.1.11", () => {
  async function upgraded(journal: string, title: string, cloudPath: string) {
    const { sha } = await import("./file-world");
    const { cloud } = await world({});
    cloud.put(`${FOLDER}/${cloudPath}`, "one");
    cloud.put(LIST, JSON.stringify({ files: { [sha("one")]: entry({ size: 3, cloudPath, itemKey: "K1", itemKeys: ["K1"] }) } }));
    const client = await createClient(cloud, "d");
    client.prefs.set("extensions.zotcloud.folderOrganization", "journal");
    client.prefs.set("extensions.zotcloud.filenamePattern", "{title}");
    client.add("K1", "one").getField = (f: string) => ({ title, publicationTitle: journal } as any)[f] || "";
    client.use();
    cloud.log.length = 0;
    await client.sync();
    await client.engine.forceFullSync();
    await client.engine.connections[0].attachmentSync.reorganizeAttachments();
    await client.engine.pushToCloud();
    const touched = cloud.log.filter(l => /^(PUT|COPY|DELETE) .*\.pdf$/.test(l));
    return { path: cloud.manifest().files[sha("one")].cloudPath, touched };
  }

  it.skipIf(ENCRYPTED)("stay where they are", async () => {
    const long = "x".repeat(230);
    for (const [journal, title, cloudPath] of [
      ["J. Clin. Oncol.", "T1", "attachments/J. Clin. Oncol./T1.pdf"],
      ["J. Clin. Oncol.", "T1", "attachments/J. Clin. Oncol./T1-7692c3ad.pdf"],
      ["Nature", "T1", "attachments/Nature/T1.pdf"],
      ["Con", "T1", "attachments/Con/T1.pdf"],
      [long, "T1", `attachments/${long}/T1.pdf`],
    ]) expect(await upgraded(journal, title, cloudPath), cloudPath).toEqual({ path: cloudPath, touched: [] });
  });

  it.skipIf(ENCRYPTED)("but a file whose folder is really another one moves, to a name under today's rules", async () => {
    const { path } = await upgraded("J. Clin. Oncol.", "T1", "attachments/Lancet/T1.pdf");
    expect(path).toMatch(/^attachments\/J\. Clin\. Oncol\/T1-[0-9a-f]{8}\.pdf$/);
  });
});
