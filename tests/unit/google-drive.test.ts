import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleDriveProvider } from "../../src/modules/providers/google-drive";
import { ConflictError, NotFoundError } from "../../src/modules/utils/errors";
import { fakeDrive, json, str } from "./fake-cloud";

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

describe("Drive uploads, delete and errors", () => {
  const error = (status: number, reason: string, headers: Record<string, string> = {}) =>
    json({ error: { code: status, message: reason, errors: [{ reason }] } }, status, headers);

  it("uploads above 5 MB are resumable, in chunks, for new and existing files", async () => {
    (provider as any).chunkSize = 1024 * 1024;
    for (const letter of ["a", "b"]) {
      const data = letter.repeat(5 * 1024 * 1024 + 7);
      drive.calls.length = 0;
      await provider.upload("/Z/big.bin", data);
      expect(drive.calls.filter(c => c.url.includes("/session/"))).toHaveLength(6);
      expect(drive.calls.some(c => c.url.includes("uploadType=resumable"))).toBe(true);
      expect(await text("/Z/big.bin")).toBe(data);
      expect(drive.files.filter(f => f.name === "big.bin")).toHaveLength(1);
    }
  });

  it("delete moves every file of that name to the trash", async () => {
    await provider.upload("/Z/a", "1");
    drive.add("a", drive.files.find(f => f.name === "Z")!.id, false, "2");
    await provider.delete("/Z/a");
    await provider.delete("/Z/a");
    expect(drive.live()).toEqual(["/Z"]);
    expect(drive.files.filter(f => f.name === "a")).toHaveLength(2);
    expect(drive.calls.some(c => c.method === "DELETE")).toBe(false);
  });

  it("D-17: a refused delete is an error", async () => {
    await provider.upload("/Z/a", "1");
    drive.state.fail = c => (c.method === "PATCH" || c.method === "DELETE" ? error(500, "backendError") : null);
    await expect(provider.delete("/Z/a")).rejects.toThrow("500");
    await expect(provider.delete("/")).rejects.toThrow("root");
  });

  it("D-24: rate limits, quota and sign-in have their own errors", async () => {
    await provider.upload("/Z/a", "1");
    const cases: Array<[number, string, string]> = [
      [403, "userRateLimitExceeded", "RateLimitError"], [403, "rateLimitExceeded", "RateLimitError"],
      [429, "tooMany", "RateLimitError"], [503, "backendError", "RateLimitError"],
      [403, "storageQuotaExceeded", "QuotaError"], [403, "forbidden", "PermanentError"],
    ];
    for (const [status, reason, name] of cases) {
      drive.state.fail = () => error(status, reason, { "Retry-After": "9" });
      await expect(provider.download("/Z/a"), reason).rejects.toMatchObject({ name });
    }
  });

  it("B-16: rejects dot segments", async () => {
    await expect(provider.download("/Z/../x")).rejects.toThrow("not allowed");
    expect(drive.calls).toHaveLength(0);
  });

  it("writeVersioned(null) that loses a race removes its own copy", async () => {
    await provider.mkdir("/Z");
    const z = drive.files[0].id;
    drive.state.fail = c => {
      if (c.url.includes("uploadType=multipart")) drive.add("m.json", z, false, "theirs");
      return null;
    };
    await expect(provider.writeVersioned("/Z/m.json", "mine", null)).rejects.toBeInstanceOf(ConflictError);
    drive.state.fail = null;
    expect(await text("/Z/m.json")).toBe("theirs");
    expect(drive.files.filter(f => !f.trashed && f.name === "m.json")).toHaveLength(1);
  });
});

describe("Drive folders with the same name (G-02)", () => {
  /** Z/a twice: the older one holds one.pdf, the newer one holds two.pdf and sub/three.pdf. */
  const twins = () => {
    const z = drive.add("Z", "root", true);
    const older = drive.add("a", z.id, true);
    const newer = drive.add("a", z.id, true);
    drive.add("one.pdf", older.id, false, "1");
    drive.add("two.pdf", newer.id, false, "2");
    drive.add("three.pdf", drive.add("sub", newer.id, true).id, false, "3");
    return { z, older, newer };
  };

  it("reads and lists all of them, oldest first", async () => {
    const { older, newer } = twins();
    drive.add("one.pdf", newer.id, false, "stale");
    expect((await provider.list("/Z/a")).map(f => f.name).sort()).toEqual(["one.pdf", "sub", "two.pdf"]);
    expect(await text("/Z/a/one.pdf")).toBe("1");
    expect(await text("/Z/a/two.pdf")).toBe("2");
    expect(await text("/Z/a/sub/three.pdf")).toBe("3");
    expect(await provider.exists("/Z/a/two.pdf")).toBe(true);
    expect(older.trashed || newer.trashed).toBe(false);
  });

  it("does not report not-found from a cache that predates the second folder", async () => {
    await provider.upload("/Z/a/one.pdf", "1");
    const z = drive.files.find(f => f.name === "Z")!;
    drive.add("two.pdf", drive.add("a", z.id, true).id, false, "2");
    expect(await text("/Z/a/two.pdf")).toBe("2");
  });

  it("writes to the oldest and creates no third folder", async () => {
    const { older } = twins();
    await provider.upload("/Z/a/new.pdf", "n");
    expect(drive.files.find(f => f.name === "new.pdf")!.parent).toBe(older.id);
    await provider.mkdir("/Z/a/sub");
    expect(drive.files.filter(f => f.folder)).toHaveLength(4);
  });

  it("removes a file from all of them, and refuses to remove one of two folders", async () => {
    const { newer } = twins();
    drive.add("one.pdf", newer.id, false, "stale");
    await provider.delete("/Z/a/one.pdf");
    expect(await provider.exists("/Z/a/one.pdf")).toBe(false);
    await expect(provider.delete("/Z/a")).rejects.toThrow("2 folders");
    expect((await provider.list("/Z/a")).map(f => f.name).sort()).toEqual(["sub", "two.pdf"]);
  });
});

describe("Drive guards (G-06)", () => {
  it("does not accept an incomplete search", async () => {
    await provider.upload("/Z/a", "1");
    drive.state.fail = c => (c.url.includes("?q=") ? json({ files: [], incompleteSearch: true }) : null);
    await expect(provider.list("/Z")).rejects.toThrow("incomplete");
    await expect(provider.download("/Z/a")).rejects.toThrow("incomplete");
  });

  it("does not send a file to an upload session on another host", async () => {
    (provider as any).simpleLimit = 1;
    drive.state.fail = c => (c.url.includes("uploadType=resumable")
      ? new Response(null, { headers: { Location: "https://evil.example/session" } }) : null);
    await expect(provider.upload("/Z/a", "123")).rejects.toThrow("upload session");
    expect(drive.calls.some(c => c.url.includes("evil.example"))).toBe(false);
  });

  it("stops a resumable upload that makes no progress", async () => {
    (provider as any).simpleLimit = 1;
    (provider as any).chunkSize = 2;
    let chunks = 0;
    drive.state.fail = c => {
      if (!c.url.includes("/session/")) return null;
      // Ends even if the guard is missing.
      return ++chunks > 5 ? json({}, 400) : new Response(null, { status: 308 });
    };
    await expect(provider.upload("/Z/a", "123456")).rejects.toThrow("no progress");
    expect(chunks).toBe(1);
  });
});

it("copy() keeps the source", async () => {
  await provider.upload("/Z/a.pdf", "content");
  expect(await provider.copy("/Z/a.pdf", "/Z/sub/b.pdf")).toBe(true);
  for (const path of ["/Z/a.pdf", "/Z/sub/b.pdf"]) expect(new TextDecoder().decode(await provider.download(path))).toBe("content");
});

it("serverTime() is the Date header of a fresh answer", async () => {
  await provider.upload("/Z/a", "x");
  expect(await provider.serverTime("/Z/a")).toBeNull();
  const answer = globalThis.fetch;
  vi.stubGlobal("fetch", async (...args: any[]) => {
    const response = await (answer as any)(...args);
    response.headers.set("Date", "Tue, 01 Dec 2026 10:00:00 GMT");
    return response;
  });
  for (const path of ["/Z/a", "/Z/none"]) {
    expect(await provider.serverTime(path)).toBe(Date.UTC(2026, 11, 1, 10));
  }
});
