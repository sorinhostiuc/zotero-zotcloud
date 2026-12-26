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
      session.data.push(...call.body);
      if (session.data.length < session.total) {
        return new Response(null, { status: 308, headers: { Range: `bytes=0-${session.data.length - 1}` } });
      }
      const file = session.target ?? add(session.meta.name, session.meta.parents[0]);
      file.data = str(new Uint8Array(session.data));
      return json(view(file));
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
  return { fetch: handle, files, calls, state, add, live };
}
