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

function setup(region: "api" | "eapi" = "api", token: object = {}) {
  cloud = fakePCloud(region);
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

  it("D-07: finds the region of a token stored without a host", async () => {
    setup("eapi");
    await provider.upload("/Z/a", "1");
    await provider.upload("/Z/b", "2");
    // Both regions are asked once; everything afterwards goes to the right one.
    expect(cloud.calls.filter(c => c.url.includes("/userinfo"))).toHaveLength(2);
    expect(cloud.calls.slice(2).every(c => new URL(c.url).hostname === "eapi.pcloud.com")).toBe(true);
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
