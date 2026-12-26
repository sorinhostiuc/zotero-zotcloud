import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { runPool } from "../../src/modules/utils/transfer";
import { changed, Client, Cloud, createClient } from "./file-world";

/**
 * A file that waits for its next attempt must not hold back the others. Seen in
 * Zotero: three files answered with 503 stopped 120 downloads for 50 seconds.
 */
const FILES = 40;
const REQUEST_MS = 50;
const FAILING = [2, 5, 9, 14];
const content = (key: string) => `content of ${key}`;
const byHash = new Map(Array.from({ length: FILES }, (_, i) =>
  [createHash("sha256").update(content(`K${i}`)).digest("hex"), i]));
const realTurn = setImmediate;

const fakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() });
afterEach(() => { vi.useRealTimers(); });

/** Let the timers and the real asynchronous work (hashing) both go on until it is done. */
async function finish(work: Promise<unknown>, limitMs = 120000): Promise<void> {
  let done = false;
  let failure: unknown;
  work.then(() => { done = true; }, err => { done = true; failure = err; });
  for (let ms = 0; !done; ms += 10) {
    if (ms > limitMs) throw new Error(`not finished after ${limitMs} ms`);
    for (let i = 0; i < 4; i++) await new Promise(resolve => realTurn(resolve));
    await vi.advanceTimersByTimeAsync(10);
  }
  if (failure) throw failure;
}

interface Timeline { attempts: Map<number, number[]>; ended: Map<number, number>; peak: number; peakAfterFailure: number }

/** Requests for files take a while; the failing ones are refused twice. */
function slowCloud(cloud: Cloud, op: string, error: () => Error): Timeline {
  const seen: Timeline = { attempts: new Map(), ended: new Map(), peak: 0, peakAfterFailure: 0 };
  let active = 0;
  let failed = false;
  const request = cloud.request.bind(cloud);
  cloud.request = async (kind: string, path: string, body: () => any) => {
    // An encrypted folder names a file by its hash.
    const number = Number(/K(\d+)-\w{8}\.pdf$/.exec(path)?.[1] ?? byHash.get(/(\w{64})-\w{8}\.pdf$/.exec(path)?.[1] ?? "") ?? NaN);
    if (kind !== op || Number.isNaN(number)) return request(kind, path, body);
    const attempts = seen.attempts.get(number) || [];
    seen.attempts.set(number, [...attempts, Date.now()]);
    active++;
    seen.peak = Math.max(seen.peak, active);
    try {
      await new Promise(resolve => setTimeout(resolve, REQUEST_MS));
      if (failed) seen.peakAfterFailure = Math.max(seen.peakAfterFailure, active);
      if (FAILING.includes(number) && attempts.length < 2) { failed = true; throw error(); }
      const result = await request(kind, path, body);
      seen.ended.set(number, Date.now());
      return result;
    } finally {
      active--;
    }
  };
  return seen;
}

async function deviceWithFiles(cloud: Cloud): Promise<Client> {
  const a = await createClient(cloud, "devA");
  for (let i = 0; i < FILES; i++) { a.add(`K${i}`, content(`K${i}`)); await changed(a, `K${i}`); }
  return a;
}

for (const [name, status] of [["503 without Retry-After", 503], ["500", 500]] as const) {
  for (const direction of ["download", "upload"] as const) {
    it(`${direction}: files answered with ${name} do not hold back the others`, async () => {
      const cloud = new Cloud();
      const a = await deviceWithFiles(cloud);
      let client = a;
      let run = () => a.sync();
      if (direction === "download") {
        await a.sync();
        const b = await createClient(cloud, "devB");
        client = b;
        run = () => b.sync().then(() => {
          for (let i = 0; i < FILES; i++) expect(b.file(`K${i}`)).toBe(content(`K${i}`));
          expect(b.downloads()).toEqual([]);
        });
      }
      const seen = slowCloud(cloud, direction === "download" ? "GET" : "PUT", () => client.modules.errors.httpError("WebDAV", "x", status));
      fakeTime();
      await finish(run());

      const start = Math.min(...[...seen.attempts.values()].map(times => times[0]));
      const healthy = [...seen.ended].filter(([i]) => !FAILING.includes(i)).map(([, time]) => time - start);
      expect(healthy).toHaveLength(FILES - FAILING.length);
      // 44 requests of 50 ms, 3 at a time, need 0.75 s; the rest is slack.
      expect(Math.max(...healthy)).toBeLessThan(1500);
      expect(Math.max(...seen.ended.values()) - start).toBeLessThan(8000);
      expect(seen.peak).toBe(3);
      // The pauses between the attempts are still there.
      for (const i of FAILING) {
        const [first, second, third] = seen.attempts.get(i)!;
        expect(second - first).toBeGreaterThanOrEqual(800);
        expect(third - second).toBeGreaterThanOrEqual(2400);
      }
      if (direction === "upload") {
        expect(a.uploads()).toEqual([]);
        expect(cloud.paths(".pdf")).toHaveLength(FILES);
      }
    });
  }
}

it("a time named by the service is kept, and slows down the whole connection", async () => {
  const cloud = new Cloud();
  const a = await deviceWithFiles(cloud);
  const seen = slowCloud(cloud, "PUT", () => a.modules.errors.httpError("WebDAV", "x", 429, "", "20"));
  fakeTime();
  await finish(a.sync());
  for (const i of FAILING) {
    const [first, second] = seen.attempts.get(i)!;
    expect(second - first).toBeGreaterThanOrEqual(20000);
  }
  const start = seen.attempts.get(FAILING[0])![0];
  const during = [...seen.attempts.values()].flat().filter(t => t > start + 2 * REQUEST_MS && t < start + 20000).sort((x, y) => x - y);
  for (let i = 1; i < during.length; i++) expect(during[i] - during[i - 1]).toBeGreaterThanOrEqual(REQUEST_MS);
  expect(a.uploads()).toEqual([]);
});

it("a run ends only after its paused items, and does not start everything while they wait", async () => {
  fakeTime();
  const started: number[] = [];
  const ended: number[] = [];
  const run = runPool(Array.from({ length: 100 }, (_, i) => i), 3, async (i, place) => {
    started.push(i);
    await place.pause(() => new Promise(resolve => setTimeout(resolve, 5000)));
    ended.push(i);
    return i < 5;
  });
  await vi.advanceTimersByTimeAsync(4000);
  expect(started).toHaveLength(13);
  await finish(run);
  expect(ended.sort((x, y) => x - y)).toEqual(started);
  expect(started.length).toBeLessThan(30);

  await expect(finish(runPool([1, 2], 3, async () => { throw new Error("broken"); }))).rejects.toThrow("broken");
});
