import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { runPool } from "../../src/modules/utils/transfer";
import { changed, Client, Cloud, createClient } from "./file-world";
import { ENCRYPTED, mode, working } from "./sealed-world";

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
    for (let quiet = 0; quiet < 4; quiet = working.now ? 0 : quiet + 1) await new Promise(resolve => realTurn(resolve));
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

/** Requests for files take a while, then get the answer of `error`. */
function refuse(cloud: Cloud, op: string, starts: number[], error: () => Error | null): void {
  const request = cloud.request.bind(cloud);
  cloud.request = async (kind: string, path: string, body: () => any) => {
    if (kind !== op || !path.endsWith(".pdf")) return request(kind, path, body);
    starts.push(Date.now());
    await new Promise(resolve => setTimeout(resolve, REQUEST_MS));
    const err = error();
    if (err) throw err;
    return request(kind, path, body);
  };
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

for (const direction of ["download", "upload"] as const) {
  it(`${direction}: nothing starts on the connection before the time the service named`, async () => {
    const cloud = new Cloud();
    let client = await deviceWithFiles(cloud);
    if (direction === "download") {
      await client.sync();
      client = await createClient(cloud, "devB");
    }
    const op = direction === "download" ? "GET" : "PUT";
    let until = 0;
    const answers: number[] = [];
    const starts: number[] = [];
    fakeTime();
    refuse(cloud, op, starts, () => {
      if (until && Date.now() >= until) return null;
      answers.push(Date.now());
      until ||= Date.now() + 20000;
      return client.modules.errors.httpError("WebDAV", "x", 429, "", "20");
    });
    await finish(client.sync());
    // The three on their way when the first answer came, then silence.
    expect(starts.filter(t => t < until)).toHaveLength(3);
    expect(starts.filter(t => t >= answers[0] && t < until)).toEqual([]);
    expect(starts).toHaveLength(FILES + 3);
    expect(direction === "download" ? client.downloads() : client.uploads()).toEqual([]);
  });
}

for (const [seconds, what] of [[20, "waits"], [3600, "fails and stays queued"]] as const) {
  it(`encrypted upload: refused while the others are still being encrypted, their request ${what}`, async () => {
    mode.encrypted = true;
    try {
      const cloud = new Cloud();
      const a = await deviceWithFiles(cloud);
      const starts: number[] = [];
      let until = 0;
      fakeTime();
      refuse(cloud, "PUT", starts, () => {
        if (until && Date.now() >= until) return null;
        until ||= Date.now() + seconds * 1000;
        return a.modules.errors.httpError("WebDAV", "x", 429, "", String(seconds));
      });
      // The first is refused while the next two are being encrypted.
      working.sealing = (text) => 2 * REQUEST_MS * Math.min(Number(/content of K(\d+)$/.exec(text)?.[1] ?? 0), 2);
      await finish(a.sync().catch(() => {}), 60000);
      expect(starts.filter(t => t < until)).toHaveLength(1);
      expect(a.uploads()).toHaveLength(seconds === 20 ? 0 : FILES);
    } finally {
      working.sealing = null;
      mode.encrypted = ENCRYPTED;
    }
  });
}

it("a pause too long to wait for ends the run, and the next runs send nothing before it is over", async () => {
  const cloud = new Cloud();
  const a = await deviceWithFiles(cloud);
  const starts: number[] = [];
  fakeTime();
  const over = Date.now() + 3600000;
  refuse(cloud, "PUT", starts, () => Date.now() < over ? a.modules.errors.httpError("WebDAV", "x", 429, "", "3600") : null);
  await finish(a.sync().catch(() => {}), 10000);
  expect(starts).toHaveLength(3);
  await finish(a.sync({ manual: true, retryFailed: true }).catch(() => {}), 10000);
  expect(starts).toHaveLength(3);
  expect(a.uploads()).toHaveLength(FILES);
  vi.setSystemTime(over + 1000);
  await finish(a.sync({ manual: true, retryFailed: true }));
  expect(a.uploads()).toEqual([]);
});

for (const [name, status] of [["503", 503], ["500", 500]] as const) {
  it(`a server that is down (${name}) is not asked more than 24 times`, async () => {
    const cloud = new Cloud();
    const a = await deviceWithFiles(cloud);
    const starts: number[] = [];
    fakeTime();
    refuse(cloud, "PUT", starts, () => a.modules.errors.httpError("WebDAV", "x", status));
    await finish(a.sync().catch(() => {}));
    expect(starts.length).toBeLessThanOrEqual(24);
    expect(a.uploads()).toHaveLength(FILES);
  });
}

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
