import { beforeEach, expect, it, vi } from "vitest";
import { changed, Client, Cloud, createClient, Fault, sha } from "./file-world";

const realSetTimeout = globalThis.setTimeout;
beforeEach(() => {
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms = 0, ...args: any[]) =>
    realSetTimeout(fn, ms >= 100 ? 0 : ms, ...args)) as any);
});

const content = (key: string) => `content of ${key}`;

/** Files behave according to their number: most are fine, the others fail in different ways. */
function faults(cloud: Cloud, op: "PUT" | "GET", client: () => Client, stats: Record<string, number>): Fault {
  const hits = new Map<string, number>();
  return (request) => {
    const number = /(\d+)-\w{8}\.pdf$/.exec(request.path)?.[1];
    if (request.op !== op || !number) return;
    const { RateLimitError } = client().modules.errors;
    const hit = (hits.get(number) || 0) + 1;
    hits.set(number, hit);
    const fail = (name: string, error: Error) => { stats[name] = (stats[name] || 0) + 1; return error; };
    switch (Number(number) % 10) {
      case 1: if (hit <= 1) throw fail("503", new Error("HTTP 503")); break;
      case 2: if (hit <= 1) throw fail("429", new RateLimitError("HTTP 429", 1)); break;
      case 3: if (hit <= 1) return () => { throw fail("answer lost", new Error("Network error")); }; break;
      case 4: if (hit <= 1) {
        const file = cloud.files.get(request.path);
        return () => {
          fail("truncated", new Error());
          if (op === "PUT") cloud.files.get(request.path)!.data = cloud.files.get(request.path)!.data.slice(0, 5);
          else void file;
        };
      } break;
      case 5: if (hit <= 7) throw fail("long outage", new Error("HTTP 500")); break;
    }
  };
}

it("120 uploads and 120 downloads with failures, a cancel and crashes on both sides, then 20 the other way", async () => {
  const cloud = new Cloud();
  const stats: Record<string, number> = {};
  const keys = Array.from({ length: 120 }, (_, i) => `K${i}`);
  let a = await createClient(cloud, "devA");
  for (const key of keys) { a.add(key, content(key)); await changed(a, key); }

  // Upload: killed after 40 files, cancelled after 40 more, then to the end.
  const put = faults(cloud, "PUT", () => a, stats);
  let sent = 0;
  let stopAt = 40;
  let stop = () => {};
  cloud.fault = (request) => {
    const after = put(request);
    if (request.op === "PUT" && request.path.endsWith(".pdf") && ++sent === stopAt) {
      return () => { try { after?.(); } finally { stop(); } };
    }
    return after;
  };
  stop = () => { a.kill(); throw new Error("killed"); };
  await a.sync().catch(() => {});
  a = await a.restart();
  expect(cloud.paths(".pdf").length).toBeGreaterThan(20);
  const afterCrash = a.uploads().length;
  expect(afterCrash).toBeGreaterThan(0);

  stopAt = sent + 40;
  stop = () => a.monitor.cancel();
  await a.sync();
  expect(a.uploads().length).toBeGreaterThan(0);
  expect(a.uploads().length).toBeLessThan(afterCrash);
  for (let i = 0; i < 12 && a.uploads().length; i++) await a.sync({ manual: true, retryFailed: true });
  expect(a.uploads()).toEqual([]);
  await a.sync();

  // Every file once, complete and listed.
  const listed = cloud.manifest().files;
  expect(Object.keys(listed).sort()).toEqual(keys.map(k => sha(content(k))).sort());
  expect(cloud.paths(".pdf")).toHaveLength(120);
  const hashes = cloud.hashes();
  for (const key of keys) expect(hashes.has(sha(content(key))), key).toBe(true);

  // Download on another device: killed after 50, then to the end.
  let b = await createClient(cloud, "devB");
  const get = faults(cloud, "GET", () => b, stats);
  let read = 0;
  cloud.fault = (request) => {
    if (request.op === "GET" && request.path.endsWith(".pdf") && ++read === 50) {
      return () => { b.kill(); throw new Error("killed"); };
    }
    return get(request);
  };
  await b.sync().catch(() => {});
  b = await b.restart();
  for (let i = 0; i < 14; i++) await b.sync({ manual: true, retryFailed: true });
  for (const key of keys) expect(b.file(key), key).toBe(content(key));
  expect(b.downloads()).toEqual([]);
  expect([...b.disk.keys()].filter(p => p.includes(".part"))).toEqual([]);

  // And the other way.
  cloud.fault = () => {};
  const more = Array.from({ length: 20 }, (_, i) => `B${i}`);
  b.use();
  for (const key of more) { b.add(key, content(key)); await changed(b, key); }
  await b.sync();
  await a.sync();
  for (const key of more) expect(a.file(key), key).toBe(content(key));

  for (const kind of ["503", "429", "answer lost", "truncated", "long outage"]) expect(stats[kind], kind).toBeGreaterThan(5);
}, 60000);

it("never more than 3 transfers at the same time", async () => {
  const cloud = new Cloud();
  const a = await createClient(cloud, "devA");
  for (let i = 0; i < 20; i++) { a.add(`K${i}`, content(`K${i}`)); await changed(a, `K${i}`); }
  let peak = 0;
  cloud.fault = () => { peak = Math.max(peak, a.monitor.getState().active.length); };
  await a.sync();
  expect(cloud.paths(".pdf")).toHaveLength(20);
  expect(peak).toBe(3);
});
