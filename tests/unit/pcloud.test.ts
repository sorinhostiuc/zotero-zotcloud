import { beforeEach, describe, expect, it, vi } from "vitest";

const tokens = vi.hoisted(() => ({ stored: null as any }));
vi.mock("../../src/modules/providers/oauth-helper", () => ({
  loadTokens: () => tokens.stored,
  storeTokens: (_name: string, token: any) => { tokens.stored = token; },
  removeTokens: () => { tokens.stored = null; },
  startOAuthFlow: vi.fn(),
  refreshAccessToken: vi.fn(),
}));

import { PCloudProvider } from "../../src/modules/providers/pcloud";
import { AuthRequiredError, NotFoundError, QuotaError, RateLimitError } from "../../src/modules/utils/errors";
import { fakePCloud, json, str } from "./fake-cloud";

let cloud: ReturnType<typeof fakePCloud>;
let provider: PCloudProvider;

function setup(region: "api" | "eapi" = "api", token: object = {}, wrongHostResult = 2000) {
  cloud = fakePCloud(region, wrongHostResult);
  vi.stubGlobal("fetch", cloud.fetch);
  vi.stubGlobal("FormData", undefined); // as in the plugin sandbox
  (globalThis as any).Zotero.Prefs.get = () => "id";
  tokens.stored = { accessToken: "t", expiresAt: 1, tokenType: "Bearer", ...token };
  provider = new PCloudProvider();
}
const download = async (p: string) => str(new Uint8Array(await provider.download(p)));

beforeEach(() => setup());

describe("pCloud", () => {
  it("D-06 D-08: uploads without FormData, into missing nested folders", async () => {
    for (const name of ["Ștefănescu ț ü.pdf", "O'Brien #1 100%.pdf", "quote\"d.pdf"]) {
      await provider.upload(`/Z/attachments/Smith/2024/${name}`, name);
      expect(await download(`/Z/attachments/Smith/2024/${name}`)).toBe(name);
    }
    await provider.upload("/Z/empty", new ArrayBuffer(0));
    expect((await provider.download("/Z/empty")).byteLength).toBe(0);
    expect(await provider.list("/Z/attachments/Smith/2024")).toHaveLength(3);
  });

  it("D-07: uses the API host that came with the token", async () => {
    setup("eapi", { apiHost: "eapi.pcloud.com" });
    await provider.upload("/Z/a", "1");
    expect(cloud.calls.every(c => new URL(c.url).hostname === "eapi.pcloud.com")).toBe(true);
  });

  const hosts = () => cloud.calls.map(c => new URL(c.url).hostname);

  it("D-07: finds the region of a token stored without a host", async () => {
    setup("eapi");
    await provider.upload("/Z/a", "1");
    await provider.upload("/Z/b", "2");
    // The wrong region is asked once; everything afterwards goes to the right one.
    expect(hosts()[0]).toBe("api.pcloud.com");
    expect(hosts().slice(1).every(h => h === "eapi.pcloud.com")).toBe(true);
  });

  for (const code of [1000, 2000, 2094]) {
    it(`G-03: result ${code} from one host means: try the other`, async () => {
      setup("eapi", {}, code);
      await provider.upload("/Z/a", "1");
      expect(await download("/Z/a")).toBe("1");
      // Also when the token names the wrong one.
      setup("api", { apiHost: "eapi.pcloud.com" }, code);
      await provider.upload("/Z/a", "1");
      expect(hosts().at(-1)).not.toBe("eapi.pcloud.com");
    });
  }

  it("G-03: refused by both hosts is a sign-in problem", async () => {
    cloud.state.fail = () => json({ result: 2094, error: "Invalid 'access_token' provided." });
    await expect(provider.list("/")).rejects.toBeInstanceOf(AuthRequiredError);
    expect(hosts()).toEqual(["api.pcloud.com", "eapi.pcloud.com"]);
  });

  it("G-06: other errors are passed on, not turned into a sign-in problem", async () => {
    cloud.state.fail = () => json({ result: 5000, error: "Internal error." });
    await expect(provider.list("/")).rejects.toThrow("Internal error");
    expect(hosts()).toEqual(["api.pcloud.com"]);
    cloud.state.fail = c => (c.url.includes("//api.")
      ? json({ result: 2000, error: "Log in failed." })
      : json({ result: 5000, error: "Internal error." }));
    await expect(provider.list("/")).rejects.toThrow("Internal error");
  });

  it("G-06: an upload stored with another size is a failure", async () => {
    cloud.state.fail = c => (c.url.includes("/uploadfile")
      ? json({ result: 0, metadata: [{ name: "a", size: 1, fileid: 1 }] }) : null);
    await expect(provider.upload("/Z/a", "123")).rejects.toThrow("not stored completely");
  });

  it("D-07: never sends the token to another host", async () => {
    setup("api", { apiHost: "evil.example" });
    await expect(provider.list("/")).rejects.toThrow("evil.example");
    expect(cloud.calls).toHaveLength(0);
  });

  it("B-15: the token is never part of a URL", async () => {
    setup("eapi");
    await provider.upload("/Z/a", "1");
    await provider.download("/Z/a");
    expect(cloud.calls.some(c => /access_token|=t(&|$)/.test(c.url))).toBe(false);
  });

  it("checks result: refused sign-in, missing paths, quota, limits", async () => {
    await expect(provider.download("/Z/none")).rejects.toBeInstanceOf(NotFoundError);
    await expect(provider.list("/Z/none")).rejects.toBeInstanceOf(NotFoundError);
    await expect(provider.getFileInfo("/Z/none")).rejects.toBeInstanceOf(NotFoundError);
    expect(await provider.exists("/Z/none")).toBe(false);
    for (const [result, type] of [[2008, QuotaError], [4000, RateLimitError], [2000, AuthRequiredError]] as const) {
      cloud.state.fail = c => (c.url.includes("/uploadfile") ? json({ result, error: "x" }) : null);
      await expect(provider.upload("/Z/a", "1")).rejects.toBeInstanceOf(type);
    }
    cloud.state.fail = () => json({ result: 5000, error: "Internal error." });
    await expect(provider.exists("/Z/a")).rejects.toThrow("Internal error");
  });

  it("D-08 D-17: deletes folders, and reports a refused delete", async () => {
    await provider.upload("/Z/gone/x", "1");
    await provider.delete("/Z/gone");
    await expect(provider.list("/Z/gone")).rejects.toBeInstanceOf(NotFoundError);
    await provider.delete("/Z/gone");
    await provider.upload("/Z/a", "1");
    cloud.state.fail = () => json({ result: 2003, error: "Access denied." });
    await expect(provider.delete("/Z/a")).rejects.toThrow("Access denied");
    await expect(provider.mkdir("/Z/b")).rejects.toThrow("Access denied");
    await expect(provider.delete("/")).rejects.toThrow("root");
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
