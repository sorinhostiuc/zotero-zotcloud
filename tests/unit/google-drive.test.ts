import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleDriveProvider } from "../../src/modules/providers/google-drive";
import { NotFoundError } from "../../src/modules/utils/errors";
import { fakeDrive, str } from "./fake-cloud";

let drive: ReturnType<typeof fakeDrive>;
let provider: GoogleDriveProvider;
const text = async (p: string) => str(new Uint8Array(await provider.download(p)));

beforeEach(() => {
  drive = fakeDrive();
  vi.stubGlobal("fetch", drive.fetch);
  provider = new GoogleDriveProvider();
  (provider as any).token = { accessToken: "t", expiresAt: Date.now() + 3600e3 };
});

describe("Drive lookups and listings", () => {
  it("D-02: lists every page", async () => {
    for (let i = 0; i < 7; i++) await provider.upload(`/Z/c/${i}.json`, "x");
    drive.state.pageSize = 2;
    expect((await provider.list("/Z/c")).map(f => f.name).sort()).toHaveLength(7);
  });

  it("list of a missing folder is not an empty folder", async () => {
    await expect(provider.list("/Z/none")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("D-10: names with quotes and backslashes", async () => {
    for (const name of ["O'Brien 2020.pdf", "a\\b'c.pdf", "Ștefănescu ț.pdf", "a #1 100% ü.pdf"]) {
      await provider.upload(`/Z/it's/${name}`, name);
      expect(await text(`/Z/it's/${name}`)).toBe(name);
    }
  });

  it("D-22: a folder named like its parent is not collapsed into it", async () => {
    await provider.upload("/Z/x/x/q.pdf", "1");
    await provider.upload("/Z/x/x/r.pdf", "2");
    expect(drive.live()).toEqual(["/Z", "/Z/x", "/Z/x/x", "/Z/x/x/q.pdf", "/Z/x/x/r.pdf"]);
  });

  it("D-16: follows files re-created by another device", async () => {
    await provider.upload("/Z/a/m.json", "old");
    expect(await text("/Z/a/m.json")).toBe("old");
    for (const f of drive.files) f.trashed = true;
    const z = drive.add("Z", "root", true);
    const a = drive.add("a", z.id, true);
    drive.add("m.json", a.id, false, "new");
    expect(await text("/Z/a/m.json")).toBe("new");
    expect((await provider.list("/Z/a")).map(f => f.name)).toEqual(["m.json"]);
    // Permanently removed ids, as after "empty trash".
    drive.files.length = 0;
    await expect(provider.download("/Z/a/m.json")).rejects.toBeInstanceOf(NotFoundError);
    await provider.upload("/Z/a/m.json", "again");
    expect(drive.live()).toEqual(["/Z", "/Z/a", "/Z/a/m.json"]);
  });

  it("the oldest of several files with one name wins, in lookups and listings", async () => {
    const z = drive.add("Z", "root", true);
    drive.add("Z", "root", true);
    drive.add("m.json", z.id, false, "oldest");
    drive.add("m.json", z.id, false, "newer");
    expect(await text("/Z/m.json")).toBe("oldest");
    const listed = await provider.list("/Z");
    expect(listed).toHaveLength(1);
    expect(listed[0].size).toBe("oldest".length);
  });

  it("does not create a second folder when a lookup page is empty but not the last", async () => {
    await provider.upload("/Z/m.json", "1");
    (provider as any).folderCache.clear();
    drive.state.emptyFirstPage = true;
    await provider.upload("/Z/n.json", "2");
    expect(drive.files.filter(f => f.name === "Z")).toHaveLength(1);
  });

  it("parallel uploads create each folder once", async () => {
    await Promise.all(["a", "b", "c"].map(n => provider.upload(`/Z/attachments/${n}.pdf`, n)));
    expect(drive.files.filter(f => f.folder)).toHaveLength(2);
  });
});
