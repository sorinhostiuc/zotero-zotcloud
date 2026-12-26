import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Login manager as the given Zotero major version behaves (audit B-02, D-12). */
function fakeLogins(version: 7 | 10 | 11, broken = false) {
  let logins: any[] = [];
  const check = () => { if (broken) throw new Error("unavailable"); };
  const find = (origin: string, realm: string | null) => {
    check();
    return logins.filter(l => l.origin === origin && l.httpRealm === realm);
  };
  const add = (l: any) => { check(); logins.push(l); };
  const remove = (l: any) => { check(); logins = logins.filter(x => x !== l); };
  const modify = (a: any, b: any) => { check(); logins[logins.indexOf(a)] = b; };
  const gone = () => { throw new Error("is not a function"); };
  return {
    all: () => logins,
    isLoggedIn: true,
    searchLoginsAsync: async (q: any) => find(q.origin, q.httpRealm),
    addLoginAsync: async (l: any) => add(l),
    addLogin: version === 7 ? add : gone,
    findLogins: version === 11 ? gone : (o: string, _f: any, r: string) => find(o, r),
    removeLogin: version === 11 ? gone : remove,
    modifyLogin: version === 11 ? gone : modify,
    removeLoginAsync: version === 11 ? async (l: any) => remove(l) : undefined,
    modifyLoginAsync: version === 11 ? async (a: any, b: any) => modify(a, b) : undefined,
  };
}

let prefs: Map<string, any>;
let logins: ReturnType<typeof fakeLogins>;
let logged: string[];

function useLogins(version: 7 | 10 | 11, broken = false) {
  logins = fakeLogins(version, broken);
  (globalThis as any).Services.logins = logins;
  (globalThis as any).Components.classes = {
    "@mozilla.org/login-manager;1": { getService: () => logins },
    "@mozilla.org/login-manager/loginInfo;1": {
      createInstance: () => ({
        init(origin: string, _f: any, httpRealm: string, username: string, password: string) {
          Object.assign(this, { origin, httpRealm, username, password });
        },
      }),
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  prefs = new Map();
  logged = [];
  const Zotero = (globalThis as any).Zotero;
  Zotero.log = (message: string) => logged.push(message);
  Zotero.Prefs = {
    get: (name: string) => prefs.get(name),
    set: (name: string, value: any) => prefs.set(name, value),
    clear: (name: string) => prefs.delete(name),
  };
  useLogins(10);
});

afterEach(() => vi.unstubAllGlobals());

const P = "extensions.zotcloud.";
const token = (n: string, expiresAt = Date.now() + 3600e3) =>
  ({ accessToken: "access-" + n, refreshToken: "refresh-" + n, expiresAt, tokenType: "Bearer" });
const secretPrefs = () => [...prefs].filter(([, v]) => /secret|access-/i.test(String(v)));
const oauth = () => import("../../src/modules/providers/oauth-helper");
const webdav = () => import("../../src/modules/providers/webdav");

describe.each([7, 10, 11] as const)("credentials on Zotero %i", (version) => {
  beforeEach(() => useLogins(version));

  it("stores tokens in the password manager only, replaces and removes them", async () => {
    const { storeTokens, loadTokens, removeTokens } = await oauth();
    await storeTokens("Dropbox", token("one"));
    await storeTokens("Dropbox", token("two"));
    expect((await loadTokens("Dropbox"))?.accessToken).toBe("access-two");
    expect(logins.all()).toHaveLength(1);
    expect(secretPrefs()).toEqual([]);
    await removeTokens("Dropbox");
    expect(await loadTokens("Dropbox")).toBeNull();
    expect(logins.all()).toEqual([]);
  });

  it("migrates a token and a password left in preferences", async () => {
    prefs.set(P + "dropbox._token", JSON.stringify(token("old")));
    prefs.set(P + "webdav._password", "SECRET-pw");
    const { loadTokens } = await oauth();
    expect((await loadTokens("Dropbox"))?.accessToken).toBe("access-old");
    const { prepareCredentials } = await webdav();
    await prepareCredentials();
    expect(secretPrefs()).toEqual([]);
    expect(logins.all().map(l => l.password)).toContain("SECRET-pw");
  });
});

it("Disconnect removes the preference copy of a token too", async () => {
  prefs.set(P + "dropbox._token", JSON.stringify(token("left")));
  const { removeTokens } = await oauth();
  await removeTokens("Dropbox");
  expect(secretPrefs()).toEqual([]);
});

it("keeps the old preference, writes no new one and says so without a password manager", async () => {
  useLogins(11, true);
  prefs.set(P + "webdav._password", "SECRET-old");
  const { loadTokens, storeTokens } = await oauth();
  const { prepareCredentials, webdavPassword } = await webdav();
  await prepareCredentials();
  expect(await webdavPassword("webdav")).toBe("SECRET-old");
  await storeTokens("Dropbox", token("new"));
  expect((await loadTokens("Dropbox"))?.accessToken).toBe("access-new");
  expect([...prefs.keys()]).toEqual([P + "webdav._password"]);
  const { transferMonitor } = await import("../../src/modules/core/transfer-monitor");
  expect(transferMonitor.getState().notices).toHaveLength(1);
  expect(logged.join()).not.toMatch(/SECRET|access-/);
});

it("does not store a token refreshed while the provider was disconnected", async () => {
  prefs.set(P + "dropbox.clientId", "id");
  const { storeTokens, loadTokens, removeTokens } = await oauth();
  await storeTokens("Dropbox", token("old", 0));
  let answer!: (r: any) => void;
  vi.stubGlobal("fetch", () => new Promise(resolve => { answer = resolve; }));
  const { DropboxProvider } = await import("../../src/modules/providers/dropbox");
  const refreshing = new DropboxProvider().authenticate().catch(err => err);
  await vi.waitFor(() => expect(answer).toBeDefined());
  await removeTokens("Dropbox");
  answer({ ok: true, json: async () => ({ access_token: "access-late", expires_in: 3600 }) });
  await refreshing;
  expect(await loadTokens("Dropbox")).toBeNull();
  expect(logins.all()).toEqual([]);
  expect(secretPrefs()).toEqual([]);
});

describe("WebDAV connections", () => {
  async function connect(key: string, url: string, user: string, password: string) {
    const { WebDAVProvider } = await webdav();
    const provider = new (WebDAVProvider as any)(key);
    provider.configure(url, user, password);
    await provider.persist();
    return provider;
  }
  async function saved(key: string) {
    const { WebDAVProvider } = await webdav();
    const provider: any = new (WebDAVProvider as any)(key);
    vi.spyOn(provider, "propfind").mockResolvedValue("");
    await provider.authenticate();
    return [provider.baseUrl, provider.username, provider.password];
  }

  it("configure() alone saves nothing", async () => {
    const { WebDAVProvider } = await webdav();
    new WebDAVProvider().configure("https://typo.example", "u", "SECRET-typo");
    await new Promise(resolve => setTimeout(resolve));
    expect([...prefs]).toEqual([]);
    expect(logins.all()).toEqual([]);
  });

  it("each connection keeps its own server and password", async () => {
    await connect("webdav", "https://nas.example", "nas", "SECRET-nas");
    const second = await connect("pcloud-webdav", "https://pcloud.example", "pc", "SECRET-pc");
    expect(await saved("webdav")).toEqual(["https://nas.example", "nas", "SECRET-nas"]);
    expect(await saved("pcloud-webdav")).toEqual(["https://pcloud.example", "pc", "SECRET-pc"]);
    await second.disconnect();
    expect(await saved("webdav")).toEqual(["https://nas.example", "nas", "SECRET-nas"]);
    expect(logins.all()).toHaveLength(1);
  });

  it.each([["pcloud-webdav"], ["webdav", "pcloud-webdav"]])(
    "keeps a profile with the shared settings working (%s)", async (...keys) => {
      prefs.set(P + "providers", JSON.stringify(keys.map(key => ({ key }))));
      prefs.set(P + "webdav.url", "https://dav.example");
      prefs.set(P + "webdav.username", "u");
      prefs.set(P + "webdav._password", "SECRET-shared");
      const { prepareCredentials } = await webdav();
      await prepareCredentials();
      for (const key of keys) {
        expect(await saved(key)).toEqual(["https://dav.example", "u", "SECRET-shared"]);
      }
      expect(logins.all()).toHaveLength(keys.length);
      expect(secretPrefs()).toEqual([]);
    });

  it("never logs the password or saves userinfo in the URL", async () => {
    const provider = await connect("webdav", "https://me:SECRET-url@dav.example", "", "");
    vi.spyOn(provider, "propfind").mockResolvedValue("");
    await provider.authenticate();
    expect(prefs.get(P + "webdav.url")).toBe("https://dav.example");
    expect(logged.join()).not.toMatch(/SECRET|S\*\*\*|len=/);
    expect(logins.all()[0].password).toBe("SECRET-url");
  });
});

it("keeps saved connections that are not restored yet, and drops disconnected ones", async () => {
  prefs.set(P + "providers", JSON.stringify([{ key: "webdav" }, { key: "dropbox" }]));
  const { SyncEngine } = await import("../../src/modules/core/sync-engine");
  const engine = new SyncEngine({ deviceId: "d" } as any, {} as any);
  const keys = () => JSON.parse(prefs.get(P + "providers")).map((c: any) => c.key);
  engine.showPendingFailures = async () => {};
  engine.addProvider("webdav", { getName: () => "w" } as any, "/ZotCloud");
  expect(keys()).toEqual(["webdav", "dropbox"]);
  engine.removeProvider("webdav");
  expect(keys()).toEqual(["dropbox"]);
});

describe("pCloud sign-in (D-07)", () => {
  /** Run the sign-in through Zotero's server endpoint, answering like pCloud. */
  async function signIn(hostname: string, answer: object) {
    const Zotero = (globalThis as any).Zotero;
    Zotero.Server = { Endpoints: {} };
    Zotero.launchURL = (url: string) => {
      const state = new URL(url).searchParams.get("state")!;
      const Endpoint = Zotero.Server.Endpoints["/oauth/callback"];
      new Endpoint().init({ query: { code: "c", state, hostname } });
    };
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return { ok: true, json: async () => answer };
    });
    const { startOAuthFlow } = await oauth();
    const token = await startOAuthFlow({
      providerName: "pCloud", authUrl: "https://my.pcloud.com/oauth2/authorize",
      tokenUrl: "https://api.pcloud.com/oauth2_token", clientId: "id", scopes: [],
      redirectPort: 23119, usePKCE: false,
      regionalTokenUrls: {
        "api.pcloud.com": "https://api.pcloud.com/oauth2_token",
        "eapi.pcloud.com": "https://eapi.pcloud.com/oauth2_token",
      },
    }).catch((err: Error) => err);
    return { token: token as any, urls };
  }

  it("exchanges the code on the account's host and records it", async () => {
    const { token, urls } = await signIn("eapi.pcloud.com", { result: 0, access_token: "a" });
    expect(urls).toEqual(["https://eapi.pcloud.com/oauth2_token"]);
    expect(token.apiHost).toBe("eapi.pcloud.com");
  });

  it("sends nothing to any other host", async () => {
    const { token, urls } = await signIn("evil.example", { result: 0, access_token: "a" });
    expect(token).toBeInstanceOf(Error);
    expect(urls).toEqual([]);
  });

  it("does not accept an error answered with HTTP 200", async () => {
    const { token } = await signIn("api.pcloud.com", { result: 2012, error: "Invalid code." });
    expect(token.message).toContain("2012");
  });
});
