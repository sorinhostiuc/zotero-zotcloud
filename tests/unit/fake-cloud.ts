/** In-memory doubles of the cloud APIs, following the documented behaviour (not the real services). */
import { vi } from "vitest";

export const str = (body: any): string =>
  body == null ? "" : typeof body === "string" ? body : new TextDecoder().decode(body);
export const bytes = (s: string) => new TextEncoder().encode(s);
export const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers });

export interface Call { method: string; url: string; headers: Record<string, string>; body: any }

const FOLDER = "application/vnd.google-apps.folder";
export interface DriveFile {
  id: string; name: string; parent: string; folder: boolean; data: string; created: number; trashed: boolean;
}

export function fakeDrive() {
  const files: DriveFile[] = [];
  const calls: Call[] = [];
  const sessions = new Map<string, { target?: DriveFile; meta: any; data: number[]; total: number }>();
  const state = { pageSize: 1000, emptyFirstPage: false, fail: null as null | ((c: Call) => Response | null) };
  let seq = 0;
  const add = (name: string, parent = "root", folder = false, data = "") => {
    const file = { id: `id${++seq}`, name, parent, folder, data, created: seq, trashed: false };
    files.push(file);
    return file;
  };
  const trashed = (f: DriveFile): boolean =>
    f.trashed || (f.parent !== "root" && trashed(files.find(p => p.id === f.parent)!));
  const view = (f: DriveFile) => ({
    id: f.id, name: f.name, parents: [f.parent], trashed: trashed(f), size: String(f.data.length),
    mimeType: f.folder ? FOLDER : "application/octet-stream",
  });
  const missing = (id: string) =>
    json({ error: { code: 404, message: `File not found: ${id}.`, errors: [{ reason: "notFound" }] } }, 404);
  const unquote = (s: string) => s.replace(/\\(.)/g, "$1");

  const handle = vi.fn(async (input: string, init: any = {}) => {
    const call = { method: init.method || "GET", url: input, headers: init.headers || {}, body: init.body };
    calls.push(call);
    const injected = state.fail?.(call);
    if (injected) return injected;
    const url = new URL(input);
    const upload = url.pathname.includes("/upload/");
    const uploadType = url.searchParams.get("uploadType");

    if (url.pathname.startsWith("/session/")) {
      const session = sessions.get(url.pathname)!;
      const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(call.headers["Content-Range"])!;
      if (Number(range[1]) !== session.data.length) return json({}, 400);
      for (const b of call.body) session.data.push(b);
      if (session.data.length < session.total) {
        return new Response(null, { status: 308, headers: { Range: `bytes=0-${session.data.length - 1}` } });
      }
      const file = session.target ?? add(session.meta.name, session.meta.parents[0]);
      file.data = str(new Uint8Array(session.data));
      return json(view(file));
    }

    const source = /\/files\/([^/]+)\/copy$/.exec(url.pathname)?.[1];
    if (source) {
      const from = files.find(f => f.id === source && !trashed(f));
      if (!from) return missing(source);
      const { name, parents } = JSON.parse(call.body);
      return json(view(add(name, parents[0], false, from.data)));
    }
    const id = /\/files\/([^/]+)$/.exec(url.pathname)?.[1];
    const file = id ? files.find(f => f.id === id) : undefined;
    if (id && !file) return missing(id);
    if (uploadType === "resumable") {
      const path = `/session/${sessions.size + 1}`;
      sessions.set(path, {
        target: file, meta: JSON.parse(str(call.body) || "{}"), data: [],
        total: Number(call.headers["X-Upload-Content-Length"]),
      });
      return new Response(null, { headers: { Location: url.origin + path } });
    }
    if (file) {
      if (call.method === "DELETE") { files.splice(files.indexOf(file), 1); return new Response(null, { status: 204 }); }
      if (call.method === "PATCH" && upload) { file.data = str(call.body); return json(view(file)); }
      if (call.method === "PATCH") {
        const change = JSON.parse(str(call.body) || "{}");
        if ("trashed" in change) file.trashed = change.trashed;
        if (change.name) file.name = change.name;
        return json(view(file));
      }
      if (url.searchParams.get("alt") === "media") return new Response(file.data);
      return json(view(file));
    }
    if (call.method === "GET") {
      const q = url.searchParams.get("q")!;
      const lit = String.raw`'((?:[^'\\]|\\.)*)'`;
      const clause = `(?:name = ${lit}|${lit} in parents|trashed = false)`;
      if (!new RegExp(`^${clause}( and ${clause})*$`).test(q)) return json({ error: { code: 400, message: "Invalid Value" } }, 400);
      const parent = new RegExp(`${lit} in parents`).exec(q)?.[1];
      const name = new RegExp(`name = ${lit}`).exec(q)?.[1];
      if (parent && parent !== "root" && !files.some(f => f.id === parent)) return missing(parent);
      const found = files.filter(f => !trashed(f) && (!parent || f.parent === parent) &&
        (name === undefined || f.name === unquote(name)));
      // Without orderBy the order is arbitrary: newest first here.
      found.sort((a, b) => url.searchParams.get("orderBy") === "createdTime" ? a.created - b.created : b.created - a.created);
      const token = url.searchParams.get("pageToken");
      if (state.emptyFirstPage && !token) return json({ files: [], nextPageToken: "0" });
      const size = Math.min(Number(url.searchParams.get("pageSize") || 100), state.pageSize);
      const offset = Number(token || 0);
      return json({
        files: found.slice(offset, offset + size).map(view),
        ...(offset + size < found.length ? { nextPageToken: String(offset + size) } : {}),
      });
    }
    if (uploadType === "multipart") {
      const boundary = call.headers["Content-Type"].split("boundary=")[1];
      const parts = str(call.body).split(`--${boundary}`);
      const meta = JSON.parse(parts[1].split("\r\n\r\n")[1]);
      const data = parts[2].slice(parts[2].indexOf("\r\n\r\n") + 4, -2);
      return json(view(add(meta.name, meta.parents[0], false, data)));
    }
    const meta = JSON.parse(str(call.body));
    return json(view(add(meta.name, meta.parents[0], meta.mimeType === FOLDER)));
  });

  const path = (f: DriveFile): string =>
    (f.parent === "root" ? "" : path(files.find(p => p.id === f.parent)!)) + "/" + f.name;
  const live = () => files.filter(f => !trashed(f)).map(path).sort();
  stubXHR(handle);
  return { fetch: handle, files, calls, state, add, live };
}

export function fakeDropbox() {
  const files = new Map<string, { data: Uint8Array; rev: string }>();
  const folders = new Set<string>();
  const calls: Call[] = [];
  const cursors = new Map<string, { rest: unknown[] }>();
  const sessions = new Map<string, number[]>();
  const state = { pageSize: 2000, uploadLimit: 150 * 1024 * 1024, fail: null as null | ((c: Call) => Response | null) };
  let seq = 0;
  const error = (summary: string, status = 409) => json({ error_summary: `${summary}/..` }, status);
  const put = (path: string, data: Uint8Array) => {
    files.set(path, { data, rev: `rev${++seq}` });
    for (let d = path.slice(0, path.lastIndexOf("/")); d; d = d.slice(0, d.lastIndexOf("/"))) folders.add(d);
    return meta(path);
  };
  const meta = (path: string) => folders.has(path)
    ? { ".tag": "folder", name: path.split("/").pop(), path_display: path }
    : { ".tag": "file", name: path.split("/").pop(), path_display: path, size: files.get(path)!.data.length, rev: files.get(path)!.rev };
  const children = (dir: string) => [...folders, ...files.keys()]
    .filter(p => p.startsWith(dir + "/") && !p.slice(dir.length + 1).includes("/")).sort().map(meta);
  const page = (items: unknown[]) => {
    const rest = items.slice(state.pageSize);
    const cursor = rest.length ? `c${++seq}` : "";
    if (cursor) cursors.set(cursor, { rest });
    return json({ entries: items.slice(0, state.pageSize), cursor, has_more: !!cursor });
  };
  const commit = (arg: any, data: Uint8Array) => {
    const old = files.get(arg.path);
    const tag = arg.mode?.[".tag"];
    if ((tag === "add" && old) || (tag === "update" && old?.rev !== arg.mode.update)) return error("path/conflict/file");
    return json(put(arg.path, data));
  };

  const handle = vi.fn(async (url: string, init: any = {}) => {
    const call = { method: init.method || "GET", url, headers: init.headers || {}, body: init.body };
    calls.push(call);
    const injected = state.fail?.(call);
    if (injected) return injected;
    const header = call.headers["Dropbox-API-Arg"];
    // Header values must be ASCII; fetch itself refuses characters above 0xFF.
    if (header && /[^\x20-\x7e]/.test(header)) return new Response("could not decode input as JSON", { status: 400 });
    const endpoint = new URL(url).pathname.replace(/^\/2\//, "");
    const arg = JSON.parse(header ?? (str(call.body) || "null"));
    const data: Uint8Array = header && call.body ? new Uint8Array(call.body) : new Uint8Array();
    if (endpoint.startsWith("files/upload") && data.length > state.uploadLimit) return error("payload_too_large", 409);
    switch (endpoint) {
      case "files/upload": return commit(arg, data);
      case "files/upload_session/start": {
        const id = `s${++seq}`;
        sessions.set(id, [...data]);
        return json({ session_id: id });
      }
      case "files/upload_session/append_v2":
      case "files/upload_session/finish": {
        const got = sessions.get(arg.cursor.session_id)!;
        if (got.length !== arg.cursor.offset) return error("incorrect_offset");
        for (const b of data) got.push(b);
        return endpoint.endsWith("finish") ? commit(arg.commit, new Uint8Array(got)) : json(null);
      }
      case "files/download": {
        const file = files.get(arg.path);
        if (!file) return error("path/not_found");
        return new Response(file.data as BodyInit, { headers: { "Dropbox-API-Result": JSON.stringify({ rev: file.rev }) } });
      }
      case "files/list_folder":
        return arg.path === "" || folders.has(arg.path) ? page(children(arg.path)) : error("path/not_found");
      case "files/list_folder/continue": return page(cursors.get(arg.cursor)!.rest);
      case "files/get_metadata":
        return files.has(arg.path) || folders.has(arg.path) ? json(meta(arg.path)) : error("path/not_found");
      case "files/create_folder_v2":
        if (folders.has(arg.path)) return error("path/conflict/folder");
        folders.add(arg.path);
        return json({});
      case "files/delete_v2": {
        if (!files.has(arg.path) && !folders.has(arg.path)) return error("path_lookup/not_found");
        for (const p of [...files.keys()]) if (p === arg.path || p.startsWith(arg.path + "/")) files.delete(p);
        for (const p of [...folders]) if (p === arg.path || p.startsWith(arg.path + "/")) folders.delete(p);
        return json({});
      }
      case "files/copy_v2": {
        const file = files.get(arg.from_path);
        if (!file) return error("from_lookup/not_found");
        if (files.has(arg.to_path)) return error("to/conflict/file");
        put(arg.to_path, file.data);
        return json({});
      }
      default: return json({});
    }
  });
  stubXHR(handle);
  return { fetch: handle, files, folders, calls, state, put };
}

/** pCloud answers HTTP 200 with a "result" code. */
export function fakePCloud(region: "api" | "eapi" = "api", wrongHostResult = 2000) {
  const files = new Map<string, Uint8Array>();
  const folders = new Set<string>(["/"]);
  const calls: Call[] = [];
  const state = { fail: null as null | ((c: Call) => Response | null) };
  const ok = (extra: object = {}) => json({ result: 0, ...extra });
  const error = (result: number, message: string) => json({ result, error: message });
  const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
  const info = (path: string) => ({
    name: path.split("/").pop(), isfolder: folders.has(path), size: files.get(path)?.length ?? 0,
    fileid: [...files.keys()].indexOf(path),
  });

  const handle = vi.fn(async (input: string, init: any = {}) => {
    const call = { method: init.method || "GET", url: input, headers: init.headers || {}, body: init.body };
    calls.push(call);
    const injected = state.fail?.(call);
    if (injected) return injected;
    const url = new URL(input);
    if (url.hostname === "content.pcloud.com") return new Response(files.get(decodeURIComponent(url.pathname)) as BodyInit);
    if (url.hostname !== `${region}.pcloud.com` || call.headers.Authorization !== "Bearer t") {
      return error(wrongHostResult, "Log in failed.");
    }
    const method = url.pathname.slice(1);
    const path = url.searchParams.get("path") ?? "";
    switch (method) {
      case "userinfo": return ok({ quota: 100, usedquota: 1 });
      case "createfolderifnotexists":
        if (!folders.has(parentOf(path))) return error(2002, "A component of parent directory does not exist.");
        folders.add(path);
        return ok();
      case "uploadfile": {
        if (!folders.has(path)) return error(2005, "Directory does not exist.");
        const boundary = call.headers["Content-Type"].split("boundary=")[1];
        const raw: Uint8Array = call.body;
        const all = str(raw);
        const head = all.slice(0, all.indexOf("\r\n\r\n") + 4);
        const filename = /filename="([^"]*)"/.exec(head)![1];
        const start = bytes(head).length;
        const data = raw.slice(start, raw.length - bytes(`\r\n--${boundary}--\r\n`).length);
        const target = `${path === "/" ? "" : path}/${filename}`;
        files.set(target, data);
        return ok({ metadata: [info(target)] });
      }
      case "getfilelink":
        return files.has(path)
          ? ok({ hosts: ["content.pcloud.com"], path: encodeURI(path).replace(/#/g, "%23").replace(/\?/g, "%3F") })
          : error(2009, "File not found.");
      case "listfolder":
        if (!folders.has(path)) return error(2005, "Directory does not exist.");
        return ok({ metadata: { contents: [...folders, ...files.keys()]
          .filter(p => p !== "/" && p !== path && parentOf(p) === path).map(info) } });
      case "stat":
        return files.has(path) || folders.has(path) ? ok({ metadata: info(path) }) : error(2009, "File not found.");
      case "deletefile":
        return files.delete(path) ? ok() : error(2009, "File not found.");
      case "deletefolderrecursive":
        if (!folders.has(path)) return error(2005, "Directory does not exist.");
        for (const p of [...files.keys()]) if (p.startsWith(path + "/")) files.delete(p);
        for (const p of [...folders]) if (p === path || p.startsWith(path + "/")) folders.delete(p);
        return ok();
      case "copyfile": {
        const to = url.searchParams.get("topath")!;
        if (!files.has(path)) return error(2009, "File not found.");
        if (files.has(to) && url.searchParams.get("noover") === "1") return error(2004, "File already exists.");
        files.set(to, files.get(path)!);
        return ok();
      }
      case "renamefile": {
        const from = url.searchParams.has("fileid")
          ? [...files.keys()][Number(url.searchParams.get("fileid"))] : path;
        const data = files.get(from);
        if (!data) return error(2009, "File not found.");
        files.delete(from);
        files.set(url.searchParams.get("topath")!, data);
        return ok();
      }
      default: return error(1, "unknown method");
    }
  });
  stubXHR(handle);
  return { fetch: handle, files, folders, calls, state };
}

/** Uploads use XMLHttpRequest; answer it with the same handler as fetch. */
export function stubXHR(handle: (url: string, init: any) => Promise<Response>): void {
  vi.stubGlobal("XMLHttpRequest", class {
    status = 0;
    responseText = "";
    upload: Record<string, any> = {};
    onload?: () => void;
    onerror?: () => void;
    private init: any = { headers: {} };
    private url = "";
    private reply?: Response;
    open(method: string, url: string) { this.init.method = method; this.url = url; }
    setRequestHeader(name: string, value: string) { this.init.headers[name] = value; }
    getResponseHeader(name: string) { return this.reply?.headers.get(name) ?? null; }
    abort() {}
    send(body: unknown) {
      handle(this.url, { ...this.init, body }).then(async (reply) => {
        this.reply = reply;
        this.status = reply.status;
        this.responseText = await reply.text();
        this.onload?.();
      }, () => this.onerror?.());
    }
  });
}
