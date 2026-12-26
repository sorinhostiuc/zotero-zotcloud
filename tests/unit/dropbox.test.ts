import { beforeEach, describe, expect, it, vi } from "vitest";
import { DropboxProvider } from "../../src/modules/providers/dropbox";
import { ConflictError, NotFoundError, PermanentError, QuotaError } from "../../src/modules/utils/errors";
import { fakeDropbox, str } from "./fake-cloud";

let dbx: ReturnType<typeof fakeDropbox>;
let provider: DropboxProvider;

beforeEach(() => {
  dbx = fakeDropbox();
  vi.stubGlobal("fetch", dbx.fetch);
  provider = new DropboxProvider();
  (provider as any).token = { accessToken: "t", expiresAt: Date.now() + 3600e3 };
});

describe("Dropbox", () => {
  it("D-02: lists every page", async () => {
    for (let i = 0; i < 7; i++) dbx.put(`/Z/c/${i}.json`, new Uint8Array(1));
    dbx.state.pageSize = 2;
    expect(await provider.list("/Z/c")).toHaveLength(7);
  });
});

describe("Dropbox paths, errors and large files", () => {
  const download = async (p: string) => str(new Uint8Array(await provider.download(p)));
  const fail = (match: string, response: () => Response) => {
    dbx.state.fail = c => (c.url.endsWith(match) ? response() : null);
  };

  it("D-09: non-ASCII names travel escaped in the header", async () => {
    for (const name of ["Ștefănescu ț.pdf", "Müller.pdf", "a'b #1 100%.pdf", "漢字 😀.pdf", "del\u007f.pdf"]) {
      await provider.upload(`/Z/${name}`, name);
      expect(await download(`/Z/${name}`)).toBe(name);
    }
  });

  it("maps 409 by its error tag", async () => {
    await expect(provider.download("/Z/none")).rejects.toBeInstanceOf(NotFoundError);
    fail("/files/download", () => new Response('{"error_summary":"path/restricted_content/.."}', { status: 409 }));
    await expect(provider.download("/Z/none")).rejects.toBeInstanceOf(PermanentError);
  });

  it("D-17: delete reports a refusal and accepts an absent file", async () => {
    await provider.delete("/Z/none");
    dbx.put("/Z/a", new Uint8Array(1));
    fail("/files/delete_v2", () => new Response("boom", { status: 500 }));
    await expect(provider.delete("/Z/a")).rejects.toThrow("500");
    await expect(provider.delete("/")).rejects.toThrow("root");
  });

  it("exists and mkdir do not hide failures", async () => {
    await provider.mkdir("/Z/a");
    await provider.mkdir("/Z/a");
    fail("/files/get_metadata", () => new Response("boom", { status: 500 }));
    await expect(provider.exists("/Z/a")).rejects.toThrow("500");
    fail("/files/create_folder_v2", () => new Response('{"error_summary":"path/conflict/file/.."}', { status: 409 }));
    await expect(provider.mkdir("/Z/b")).rejects.toBeInstanceOf(ConflictError);
  });

  it("D-24: rate limits and quota have their own errors", async () => {
    fail("/files/upload", () => new Response('{"error_summary":"too_many_write_operations/.."}', {
      status: 429, headers: { "Retry-After": "7" },
    }));
    await expect(provider.upload("/Z/a", "x")).rejects.toMatchObject({ name: "RateLimitError", retryAfterMs: 7000 });
    fail("/files/upload", () => new Response('{"error_summary":"path/insufficient_space/.."}', { status: 409 }));
    await expect(provider.upload("/Z/a", "x")).rejects.toBeInstanceOf(QuotaError);
  });

  it("B-16: rejects dot segments", async () => {
    await expect(provider.upload("/Z/../x", "x")).rejects.toThrow("not allowed");
    expect(dbx.calls).toHaveLength(0);
  });

  it("D-18: large files go through an upload session", async () => {
    dbx.state.uploadLimit = 10;
    (provider as any).chunkSize = 10;
    for (const size of [10, 11, 20, 35]) {
      const data = "abcdefghij".repeat(4).slice(0, size);
      await provider.upload(`/Z/${size}.bin`, data);
      expect(await download(`/Z/${size}.bin`)).toBe(data);
    }
    await expect(provider.writeVersioned("/Z/35.bin", "y".repeat(25), null)).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("Dropbox guards (G-06)", () => {
  it("a lost upload session is not a missing file", async () => {
    (provider as any).chunkSize = 4;
    dbx.state.fail = c => (c.url.endsWith("/upload_session/finish")
      ? new Response('{"error_summary":"lookup_failed/not_found/.."}', { status: 409 }) : null);
    const error = await provider.upload("/Z/a", "123456").catch(e => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).not.toBeInstanceOf(NotFoundError);
  });
});

it("copy() keeps the source and never replaces a file", async () => {
  await provider.upload("/Z/a.pdf", "content");
  expect(await provider.copy("/Z/a.pdf", "/Z/sub/b.pdf")).toBe(true);
  for (const path of ["/Z/a.pdf", "/Z/sub/b.pdf"]) expect(str(new Uint8Array(await provider.download(path)))).toBe("content");
  await provider.upload("/Z/c.pdf", "other");
  await expect(provider.copy("/Z/a.pdf", "/Z/c.pdf")).rejects.toThrow();
  expect(str(new Uint8Array(await provider.download("/Z/c.pdf")))).toBe("other");
});

it("serverTime() is the Date header of a fresh answer", async () => {
  dbx.put("/Z/a", new Uint8Array(1));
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
