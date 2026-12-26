// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { createEncryptedFolder, folderRecord, inspectFolder, usePlainFolder } from "../../src/modules/crypto/folder";
import { WebDAVProvider } from "../../src/modules/providers/webdav";
import { gated } from "../../src/modules/providers/cloud-gate";
import { Profile, str, useDisk } from "./crypto-cloud";
const PASS = "patru cuvinte fara legatura", F = "/Z", KEY = "webdav";
const files = new Map<string, Buffer>(), dirs = new Set<string>(); let raw: Buffer[] = []; let n = 0; const tags = new Map<string, string>();
let conditional = true; let hook: (m: string, p: string, res: http.ServerResponse) => boolean | Promise<boolean> = () => false;
let server: http.Server, base = "", a: Profile, b: Profile;
const writes: string[] = [];
beforeEach(async () => {
  files.clear(); dirs.clear(); raw = []; writes.length = 0; hook = () => false; conditional = true;
  server = http.createServer(async (q, r) => {
    const body: Buffer[] = []; for await (const c of q) body.push(c as Buffer);
    const data = Buffer.concat(body), p = decodeURIComponent(q.url!).replace(/\/+$/, "") || "/", m = q.method!;
    raw.push(Buffer.from(`${m} ${q.url}\n${q.rawHeaders.join("\n")}\n`), data);
    if (/PUT|DELETE|MKCOL|COPY|MOVE/.test(m)) writes.push(`${m} ${p}`);
    if (await hook(m, p, r)) return;
    const send = (s: number, b: any = "", h = {}) => { r.writeHead(s, h); r.end(b); };
    const has = files.has(p) || dirs.has(p) || p === "/";
    if (m === "PROPFIND") {
      if (!has) return send(404);
      const kids = q.headers.depth === "1" ? [...files.keys(), ...dirs].filter(x => x.startsWith(p === "/" ? "/" : p + "/") && x !== p && !x.slice(p === "/" ? 1 : p.length + 1).includes("/")) : [];
      const one = (x: string) => `<d:response><d:href>${x}</d:href><d:propstat><d:prop>${files.has(x) ? `<d:getcontentlength>${files.get(x)!.length}</d:getcontentlength>` : "<d:resourcetype><d:collection/></d:resourcetype>"}</d:prop></d:propstat></d:response>`;
      return send(207, `<d:multistatus xmlns:d="DAV:">${[p, ...kids].map(one).join("")}</d:multistatus>`);
    }
    if (m === "MKCOL") { dirs.add(p); return send(201); }
    if (m === "GET") return files.has(p) ? send(200, files.get(p), { ETag: tags.get(p)! }) : send(404);
    if (m === "PUT") {
      if (conditional && q.headers["if-none-match"] && files.has(p)) return send(412);
      if (conditional && q.headers["if-match"] && q.headers["if-match"] !== tags.get(p)) return send(412);
      files.set(p, data); tags.set(p, `"${++n}"`); return send(201, "", { ETag: tags.get(p)! });
    }
    if (m === "DELETE") { files.delete(p); return send(204); }
    send(405);
  });
  await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok)); base = `http://127.0.0.1:${(server.address() as any).port}`;
  (Zotero as any).HTTP = { request: (method: string, url: string, o: any) => new Promise((ok, no) => {
    const u = new URL(url); const q = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: o.headers }, async (r) => {
      const c: Buffer[] = []; try { for await (const x of r) c.push(x as Buffer); } catch (e) { return no(e); }
      const d = Buffer.concat(c); ok({ status: r.statusCode, statusText: r.statusMessage, responseText: d.toString(), response: new Uint8Array(d).buffer, getResponseHeader: (h: string) => r.headers[h.toLowerCase()] ?? null });
    }); q.on("error", no); if (o.body) q.write(typeof o.body === "string" ? o.body : Buffer.from(o.body)); q.end();
  }) };
  b = new Profile(); a = new Profile(); useDisk();
});
afterEach(() => { server.closeAllConnections(); server.close(); });
const dav = () => { const p = new WebDAVProvider(KEY); p.configure(base, "user", "pw"); return p; };

it("real WebDAV provider: no marker in any request line, header or body", async () => {
  const p = dav(); await createEncryptedFolder(p, KEY, F, PASS, PASS, { settleMs: 0 }); const g = gated(p, KEY, F);
  await g.mkdir(`${F}/changelog/dev-ana-laptop`); await g.upload(`${F}/changelog/dev-ana-laptop/17-x.json`, '{"title":"MARKER"}');
  await g.upload(`${F}/attachments/deadbeefdeadbeef.pdf`, "%PDF MARKER"); await g.writeVersioned(`${F}/manifest.json`, "MARKER", null);
  await g.list(`${F}/changelog`); await g.exists(`${F}/attachments/Popescu.pdf`); await g.getFileInfo(`${F}/manifest.json`); await g.serverTime(`${F}/manifest.json`);
  await g.copy(`${F}/attachments/deadbeefdeadbeef.pdf`, `${F}/attachments/Ionescu.pdf`); await g.move(`${F}/attachments/Ionescu.pdf`, `${F}/attachments/Vasile.pdf`);
  await g.upload(`${F}/manifest.json`, "MARKER 2"); await g.delete(`${F}/attachments/Vasile.pdf`);
  const all = Buffer.concat(raw).toString("latin1");
  for (const w of ["MARKER", "Popescu", "Ionescu", "Vasile", "dev-ana", "deadbeef", "changelog", "attachments", "manifest", ".pdf", "%PDF", PASS]) expect(all).not.toContain(w);
  expect(str(await g.download(`${F}/manifest.json`))).toBe("MARKER 2");
  console.log("header names seen", [...new Set(raw.map(x => x.toString("latin1")).filter(x => /^(PUT|GET|PROPFIND|DELETE|MKCOL)/.test(x)).flatMap(x => x.split("\n").slice(1).filter((_, i) => i % 2 === 0)))].join(" "));
});
const states: Array<[string, (r: http.ServerResponse) => void]> = [
  ["404", r => { r.writeHead(404); r.end(); }], ["401", r => { r.writeHead(401); r.end(); }], ["403", r => { r.writeHead(403); r.end(); }],
  ["500", r => { r.writeHead(500); r.end(); }], ["503", r => { r.writeHead(503); r.end(); }],
  ["200 html", r => { r.writeHead(200, { "Content-Type": "text/html" }); r.end("<html>login</html>"); }], ["200 empty", r => { r.writeHead(200); r.end(); }],
  ["half the header", r => { r.writeHead(200); r.end('{"format":"zotcloud-enc'); }], ["cut connection", r => { r.writeHead(200, { "Content-Length": "500" }); r.write("{"); setTimeout(() => r.destroy(), 5); }],
];
describe.each(states)("header answers: %s", (name, answer) => {
  it("encrypted: no write of any kind, no new header", async () => {
    const p = dav(); await createEncryptedFolder(p, KEY, F, PASS, PASS, { settleMs: 0 }); writes.length = 0;
    hook = (m, path, r) => m === "GET" && path === `${F}/encryption.json` ? (answer(r), true) : false;
    const g = gated(dav(), KEY, F);
    for (const call of [() => g.upload(`${F}/x`, "MARKER"), () => g.writeVersioned(`${F}/manifest.json`, "M", null), () => g.mkdir(`${F}/d`), () => g.delete(`${F}/x`), () => g.list(F), () => g.download(`${F}/x`)]) await expect(call()).rejects.toThrow();
    expect(writes).toEqual([]);
  });
  it("plain connection: only a definite 404 lets a write through", async () => {
    dirs.add(F); hook = (m, path, r) => m === "GET" && path === `${F}/encryption.json` ? (answer(r), true) : false;
    let ok = true; try { await usePlainFolder(dav(), KEY, F); await gated(dav(), KEY, F).upload(`${F}/x`, "p"); } catch { ok = false; }
    expect(ok).toBe(name === "404"); if (!ok) expect(writes).toEqual([]);
  });
});
it("K-06 real provider, server without conditional PUT: a late header of a second device", async () => {
  conditional = false; const pa = dav(), pb = dav();
  let release!: () => void; const held = new Promise<void>(ok => { release = ok; }); let holding = false, puts = 0;
  hook = async (m, p) => { if (m === "PUT" && p.endsWith("encryption.json") && ++puts === 1) { holding = true; await held; } return false; };
  b.use(); const second = createEncryptedFolder(pb, "dropbox", F, PASS, PASS).then(() => "ok", e => e.message);
  await vi.waitFor(() => expect(holding).toBe(true), 5000);
  // The author's change to this test: A sees the claim of B and steps back, so there is nothing to overwrite.
  a.use(); await expect(createEncryptedFolder(pa, KEY, F, PASS, PASS, { settleMs: 20 })).rejects.toThrow("zotcloud-enc-being-created");
  expect(folderRecord(KEY)).toBeNull();
  release(); expect(await second).toBe("ok");
  expect(puts).toBe(1);
  expect(writes.filter(w => w === `DELETE ${F}/encryption.json`)).toEqual([]);
  expect([...files.keys()]).toEqual([`${F}/encryption.json`]);
}, 20000);
it("a listing cut in the middle is an error, not an empty folder", async () => {
  dirs.add(F);
  hook = (m, _p, r) => m === "PROPFIND" ? (r.writeHead(207), r.end('<d:multistatus xmlns:d="DAV:"><d:response>'), true) : false;
  await expect(usePlainFolder(dav(), KEY, F)).rejects.toThrow();
  expect(writes).toEqual([]);
});
