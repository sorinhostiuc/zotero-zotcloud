import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueueManager } from "../../src/modules/core/queue-manager";
import { CancelToken, TransferCancelledError } from "../../src/modules/core/transfer-monitor";
import { localFileName } from "../../src/modules/utils/file-names";
import { currentVersions, entryPath, recordReplacement } from "../../src/modules/core/attachment-manifest";
import { dropboxContentHash } from "../../src/modules/core/attachment-sync";
import { classifyFailure, LocalDiskError, writeBlob } from "../../src/modules/utils/transfer";
import { AuthRequiredError, PermanentError, QuotaError, RateLimitError } from "../../src/modules/utils/errors";
import { bytes, changed, Client, Cloud, createClient, sha } from "./file-world";

describe("transfer slots", () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  it("3 in total, and a limit per connection", async () => {
    const slots = new QueueManager(3, 2);
    const running = { a: 0, b: 0 }; let maxA = 0, max = 0;
    const work = (c: "a" | "b") => slots.run(c, new CancelToken(), async () => {
      running[c]++; maxA = Math.max(maxA, running.a); max = Math.max(max, running.a + running.b);
      await settle(); await settle();
      running[c]--;
    });
    await Promise.all([..."aaaaabbbbb"].map(c => work(c as "a" | "b")));
    expect([maxA, max]).toEqual([2, 3]);
  });

  it("a throttled connection does not hold up another, and waiting can be cancelled", async () => {
    const slots = new QueueManager(3, 3);
    const token = new CancelToken();
    let started = false;
    let release = () => {};
    const first = slots.run("a", token, () => new Promise<void>(resolve => { release = resolve; }));
    slots.throttle("a", 60000);
    const waiting = slots.run("a", token, async () => { started = true; });
    expect(await slots.run("b", new CancelToken(), async () => "b")).toBe("b");
    // Not even when nothing runs on it any more.
    release(); await first;
    expect(await slots.run("b", new CancelToken(), async () => "b")).toBe("b");
    expect(started).toBe(false);
    token.cancel();
    await expect(waiting).rejects.toBeInstanceOf(TransferCancelledError);
    slots.stop();
  });
});

it("F-19: names Windows cannot store are changed there and only there", () => {
  for (const [name, expected] of [["CON.pdf", "_CON.pdf"], ['a:b?"c.pdf', "a_b__c.pdf"], ["end. ", "end"]]) {
    expect(localFileName(name, true)).toBe(expected);
  }
  expect(localFileName("What is it?.pdf", false)).toBe("What is it?.pdf");
  expect(localFileName("../../evil.pdf", false)).not.toContain("/");
  expect(new TextEncoder().encode(localFileName("ș".repeat(300) + ".pdf", false)).length).toBeLessThanOrEqual(255);
  expect(localFileName("ș".repeat(300) + ".pdf", false)).toMatch(/\.pdf$/);
});

it("failures are sorted into what helps", () => {
  expect(classifyFailure(new AuthRequiredError("x"))).toBe("auth");
  expect(classifyFailure(new QuotaError("x"))).toBe("blocked");
  expect(classifyFailure(new LocalDiskError("x"))).toBe("blocked");
  expect(classifyFailure(new PermanentError("x"))).toBe("permanent");
  expect(classifyFailure(new RateLimitError("x", 5))).toBe("temporary");
  expect(classifyFailure(new Error("Network error"))).toBe("temporary");
});

it("replacements never form a cycle, and paths cannot leave the folder", () => {
  const e = (uploadedAt: string) => ({ originalName: "", size: 1, uploadedBy: "", uploadedAt, extension: "", itemKeys: ["K"] });
  const files: any = { v1: e("3"), v2: e("2"), v3: e("1") };
  recordReplacement(files, "v2", "v1", "K");
  recordReplacement(files, "v3", "v2", "K");
  expect(currentVersions(files).get("K")).toBe("v3"); // the clock of a device does not matter
  recordReplacement(files, "v1", "v3", "K"); // back to the first content
  expect(currentVersions(files).get("K")).toBe("v1");
  expect(files.v3.supersedes.K).not.toContain("v1");
  for (const cloudPath of ["../x.pdf", "attachments/../manifest.json", "manifest.json", "attachments/_manifest.json"]) {
    expect(() => entryPath("h", { ...e(""), cloudPath } as any), cloudPath).toThrow();
  }
});

describe("large files in pieces", () => {
  it("writes a blob without reading it whole", async () => {
    const written: Uint8Array[] = [];
    (globalThis as any).IOUtils = { write: vi.fn(async (_: string, data: Uint8Array) => { written.push(data); }) };
    const size = 20 * 1024 * 1024;
    const slice = vi.fn((from: number, to: number) =>
      ({ arrayBuffer: async () => new ArrayBuffer(Math.min(to, size) - from) }));
    await writeBlob({ size, slice } as any, "/x");
    expect(written.map(w => w.length)).toEqual([8 << 20, 8 << 20, 4 << 20]);
    expect((IOUtils as any).write.mock.calls.map((c: any) => c[2].mode)).toEqual(["overwrite", "append", "append"]);
  });

  it("computes Dropbox's content hash", async () => {
    const client = await createClient(new Cloud(), "d");
    client.disk.set("/f", { data: bytes("abc"), mtime: 1 });
    const { createHash } = await import("node:crypto");
    const inner = createHash("sha256").update("abc").digest();
    expect(await dropboxContentHash("/f")).toBe(createHash("sha256").update(inner).digest("hex"));
  });
});

describe("local disk problems stop before the download", () => {
  let cloud: Cloud; let b: Client;
  beforeEach(async () => {
    cloud = new Cloud();
    const a = await createClient(cloud, "a");
    a.add("P1", "one"); await changed(a, "P1"); await a.sync();
    b = await createClient(cloud, "b");
  });

  it.each([["full disk", { isWritable: () => true, diskSpaceAvailable: 10 }],
    ["read-only folder", { isWritable: () => false, diskSpaceAvailable: 1e12 }]])("%s", async (_name, folder) => {
    (Zotero as any).File = { pathToFile: () => folder };
    cloud.resetCount();
    await b.sync();
    expect(cloud.log.filter(l => l.startsWith("GET") && l.endsWith(".pdf"))).toEqual([]);
    expect(b.downloads()).toHaveLength(1);
    (Zotero as any).File = undefined;
    await b.sync({ manual: true, retryFailed: true });
    expect(b.file("P1")).toBe("one");
    expect(cloud.hashes().has(sha("one"))).toBe(true);
  });
});
