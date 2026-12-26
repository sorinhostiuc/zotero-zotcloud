import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebDAVProvider } from "../../src/modules/providers/webdav";
import { ConflictError, NotFoundError } from "../../src/modules/utils/errors";
import { STALL_TIMEOUT_MS } from "../../src/modules/utils/transfer";

let provider: WebDAVProvider;
let answer: (method: string, url: string, opts: any) => any;
const log: string[] = [];

const reply = (status: number, body = "", headers: Record<string, string> = {}) => ({
  status, statusText: "", responseText: body, response: new ArrayBuffer(0),
  getResponseHeader: (name: string) => headers[name] ?? null,
});
const multistatus = (...hrefs: string[]) => reply(207,
  '<d:multistatus xmlns:d="DAV:">' + hrefs.map(h => `<d:response><d:href>${h}</d:href></d:response>`).join("") +
  "</d:multistatus>");

beforeEach(() => {
  log.length = 0;
  vi.stubGlobal("Zotero", {
    ...(globalThis as any).Zotero,
    HTTP: {
      request: async (method: string, url: string, opts: any) => {
        log.push(`${method} ${url}`);
        return answer(method, url, opts);
      },
    },
  });
  provider = new WebDAVProvider();
  Object.assign(provider as any, { baseUrl: "https://dav.test/root", username: "u", password: "p" });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** A PUT that stays open until aborted; returns handles to feed upload events. */
function slowPut() {
  const upload = new EventTarget();
  const xhr = Object.assign(new EventTarget(), { upload });
  let finish!: (value: any) => void;
  let aborted = false;
  answer = (method, _url, opts) => {
    if (method !== "PUT") return multistatus("/root/Z/");
    return new Promise((resolve, reject) => {
      // Zotero.HTTP's own limit.
      if (opts.timeout !== 0) setTimeout(() => reject(new Error("timed out after 30s")), opts.timeout || 30000);
      finish = resolve;
      opts.cancellerReceiver?.(() => { aborted = true; reject(new Error("cancelled")); });
      opts.requestObserver?.(xhr);
    });
  };
  const event = (type: string) => upload.dispatchEvent(Object.assign(new Event(type), { loaded: 1, total: 2, lengthComputable: true }));
  return { event, finish: () => finish(reply(201)), aborted: () => aborted };
}

describe("D-11: uploads stop only when nothing moves", () => {
  it("lets a slow but progressing upload finish, however long it takes", async () => {
    vi.useFakeTimers();
    const put = slowPut();
    const result = provider.upload("/Z/big.bin", "xx");
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS / 2);
      put.event("progress");
    }
    // The server may take its time to answer after the last byte.
    put.event("load");
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS * 2);
    put.finish();
    await expect(result).resolves.toMatchObject({ size: 2 });
    expect(put.aborted()).toBe(false);
  });

  it("aborts an upload that stalls", async () => {
    vi.useFakeTimers();
    const put = slowPut();
    const result = expect(provider.upload("/Z/big.bin", "xx")).rejects.toThrow("Network error");
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS + 1000);
    await result;
    expect(put.aborted()).toBe(true);
  });
});

describe("D-21: a web page is not a WebDAV server", () => {
  const page = () => reply(200, "<html><body><form>Please log in</form></body></html>", { "Content-Type": "text/html" });

  it("refuses it for PROPFIND and PUT", async () => {
    answer = page;
    await expect(provider.list("/")).rejects.toThrow("not a WebDAV");
    await expect((provider as any).propfind("/")).rejects.toThrow("not a WebDAV");
    answer = method => (method === "PUT" ? page() : multistatus("/root/"));
    await expect(provider.upload("/a", "x")).rejects.toThrow("web page");
  });

  it("still accepts 201 with an HTML note, as Apache answers", async () => {
    answer = method => (method === "PUT"
      ? reply(201, "<html>Created</html>", { "Content-Type": "text/html" })
      : multistatus("/root/"));
    await provider.upload("/a", "x");
  });
});

describe("WebDAV listings and deletes", () => {
  it("D-25: a folder is not its own child however the server escapes it", async () => {
    const folder = "/root/Z/%c8%98tef%27s%20%231";
    for (const self of [folder + "/", "/root/Z/Ștef's%20%231/", `https://dav.test${folder}`, "/root//Z/%C8%98tef's%20%231/"]) {
      answer = () => multistatus(self, `${folder}/f%25.txt`);
      expect((await provider.list("/Z/Ștef's #1")).map(f => f.name)).toEqual(["f%.txt"]);
    }
  });

  it("D-17: a partial delete (207) is not a success, an absent file is", async () => {
    answer = () => reply(404);
    await provider.delete("/Z/a");
    answer = () => reply(207);
    await expect(provider.delete("/Z/a")).rejects.toThrow("207");
    answer = () => reply(423);
    await expect(provider.delete("/Z/a")).rejects.toThrow("423");
  });

  it("B-16: never leaves the folder through dot segments, never deletes the root", async () => {
    answer = () => reply(204);
    for (const action of [
      () => provider.delete("/Z/../../victim"), () => provider.upload("/Z/./a", "x"),
      () => provider.download("/Z/.."), () => provider.list("/.."), () => provider.copy("/Z/a", "/Z/../b"),
      () => provider.delete("/"), () => provider.delete(""),
    ]) {
      await expect(action()).rejects.toThrow(/not allowed|root/);
    }
    expect(log).toHaveLength(0);
  });

  it("does not take an unreadable folder for a missing one", async () => {
    answer = () => reply(500);
    await expect(provider.mkdir("/Z")).rejects.toThrow("500");
    await expect(provider.exists("/Z")).rejects.toThrow("500");
    expect(log.some(l => l.startsWith("MKCOL"))).toBe(false);
    answer = () => reply(404);
    expect(await provider.exists("/Z")).toBe(false);
    await expect(provider.list("/Z")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("WebDAV guards (G-06)", () => {
  it("creating a file asks the server not to overwrite", async () => {
    const sent: Array<Record<string, string>> = [];
    answer = (method, _url, opts) => {
      if (method === "GET") return reply(404);
      if (method === "PUT") { sent.push(opts.headers); return reply(412); }
      return multistatus("/root/Z/");
    };
    await expect(provider.writeVersioned("/Z/m.json", "x", null)).rejects.toBeInstanceOf(ConflictError);
    expect(sent[0]["If-None-Match"]).toBe("*");
  });
});

it("copy() keeps the source and never replaces a file", async () => {
  const headers: any[] = [];
  let status = 201;
  answer = (method, _url, opts) => {
    if (method === "COPY") { headers.push(opts.headers); return reply(status); }
    return method === "PROPFIND" ? multistatus("/root/Z/") : reply(201);
  };
  expect(await provider.copy("/Z/a.pdf", "/Z/b.pdf")).toBe(true);
  expect(headers[0]).toMatchObject({ Destination: "https://dav.test/root/Z/b.pdf", Overwrite: "F" });
  status = 412;
  expect(await provider.copy("/Z/a.pdf", "/Z/b.pdf").catch(() => false)).toBe(false);
  expect(log.filter(l => /^(DELETE|MOVE)/.test(l))).toEqual([]);
});

it("serverTime() is the Date header of a fresh answer", async () => {
  answer = () => ({ ...multistatus("/root/Z/a"), getResponseHeader: () => null });
  expect(await provider.serverTime("/Z/a")).toBeNull();
  for (const status of [207, 404]) {
    answer = () => ({ ...multistatus("/root/Z/a"), status, getResponseHeader: (n: string) => n === "Date" ? "Tue, 01 Dec 2026 10:00:00 GMT" : null });
    expect(await provider.serverTime("/Z/a")).toBe(Date.UTC(2026, 11, 1, 10));
  }
});
