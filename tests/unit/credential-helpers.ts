import { vi } from "vitest";

/** Login manager as the given Zotero major version behaves (audit B-02, D-12). */
export function fakeLogins(version: 7 | 10 | 11, broken = false) {
  let logins: any[] = [];
  const self: any = {
    all: () => logins,
    push: (l: any) => { logins.push(stamp(l)); save(); },
    isLoggedIn: true,
    /** Calls made while locked: each one would have opened the unlock dialog. */
    prompts: 0,
    broken,
    /** What the user does with the unlock dialog, and how often it appeared. */
    answer: "accept" as "accept" | "cancel",
    dialogs: 0,
    /** When a change reaches logins.json: ms later, "never", or there is no such file. */
    writes: 0 as number | "never" | "nofile",
    /** What logins.json holds now. */
    disk: [] as any[],
    reads: 0,
  };
  let serial = 0;
  const save = () => {
    const snapshot = () => { self.disk = logins.map(l => ({ guid: l.guid, timePasswordChanged: l.timePasswordChanged })); };
    if (self.writes === 0) snapshot();
    else if (typeof self.writes === "number") setTimeout(snapshot, self.writes);
  };
  /** As Gecko: a guid for life, and a new time only with a new password. */
  const stamp = (l: any, old?: any) => Object.assign(l, {
    guid: old?.guid ?? `{guid-${++serial}}`,
    timePasswordChanged: old && old.password === l.password ? old.timePasswordChanged : ++serial,
  });
  const check = () => {
    if (!self.isLoggedIn) { self.prompts++; throw new Error("cancelled"); }
    if (self.broken) throw new Error("unavailable");
  };
  const find = (origin: string, realm: string | null | undefined) => {
    const found = logins.filter(l => l.origin === origin && (realm === undefined || l.httpRealm === realm));
    // Gecko decrypts what matches: with nothing stored it asks nothing.
    if (found.length || self.broken) check();
    return found;
  };
  const add = (l: any) => { check(); logins.push(stamp(l)); save(); };
  const remove = (l: any) => { check(); logins = logins.filter(x => x !== l); save(); };
  const modify = (a: any, b: any) => { check(); logins[logins.indexOf(a)] = stamp(b, a); save(); };
  const gone = () => { throw new Error("is not a function"); };
  self.ask = () => {
    if (self.isLoggedIn) return;
    self.dialogs++;
    if (self.answer === "cancel") throw new Error("NS_ERROR_FAILURE");
    self.isLoggedIn = true;
  };
  return Object.assign(self, {
    searchLoginsAsync: async (q: any) => find(q.origin, q.httpRealm),
    addLoginAsync: async (l: any) => add(l),
    addLogin: version === 7 ? add : gone,
    findLogins: version === 11 ? gone : (o: string, _f: any, r: string) => find(o, r),
    removeLogin: version === 11 ? gone : remove,
    modifyLogin: version === 11 ? gone : modify,
    removeLoginAsync: version === 11 ? async (l: any) => remove(l) : undefined,
    modifyLoginAsync: version === 11 ? async (a: any, b: any) => modify(a, b) : undefined,
  });
}

export let prefs: Map<string, any>;
export let logins: any;
export let logged: string[];
export let observers: Map<string, any>;

export function useLogins(version: 7 | 10 | 11, broken = false) {
  logins = fakeLogins(version, broken);
  (globalThis as any).Services.logins = logins;
  const current = logins;
  const g = globalThis as any;
  g.PathUtils = { ...g.PathUtils, profileDir: "/profile", join: (...parts: string[]) => parts.join("/") };
  g.IOUtils = {
    ...g.IOUtils,
    readJSON: async (path: string) => {
      current.reads++;
      if (path !== "/profile/logins.json" || current.writes === "nofile") throw new Error("NotFoundError");
      return { logins: current.disk };
    },
  };
  (globalThis as any).Components.classes = {
    // Gecko 115 and 140 have the first, Gecko 153 only the second.
    ...(version === 11
      ? {
        "@mozilla.org/security/internalkeytoken;1": {
          createInstance: () => ({ login: () => current.ask() }),
        },
      }
      : {
        "@mozilla.org/security/pk11tokendb;1": {
          getService: () => ({
            getInternalKeyToken: () => ({
              login: (force: boolean) => {
                if (force !== false) throw new Error("must not force a new prompt");
                current.ask();
              },
            }),
          }),
        },
      }),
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

/** A fresh profile and freshly loaded modules. */
export function freshProfile() {
  vi.resetModules();
  prefs = new Map();
  logged = [];
  observers = new Map();
  const Zotero = (globalThis as any).Zotero;
  Zotero.log = (message: string) => logged.push(message);
  Zotero.Prefs = {
    get: (name: string) => prefs.get(name),
    set: (name: string, value: any) => prefs.set(name, value),
    clear: (name: string) => prefs.delete(name),
  };
  (globalThis as any).Services.obs = {
    addObserver: (o: any, topic: string) => observers.set(topic, o),
    removeObserver: (_o: any, topic: string) => observers.delete(topic),
  };
  useLogins(10);
}

export const P = "extensions.zotcloud.";
export const token = (n: string, expiresAt = Date.now() + 3600e3) =>
  ({ accessToken: "access-" + n, refreshToken: "refresh-" + n, expiresAt, tokenType: "Bearer" });
export const secretPrefs = () => [...prefs].filter(([, v]) => /secret|access-/i.test(String(v)));
