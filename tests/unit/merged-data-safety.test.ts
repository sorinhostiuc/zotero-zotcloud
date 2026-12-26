/**
 * Data safety that holds only with lot FILES' upload-first Push (contract 8).
 * NEEDS lot/files: it is skipped while that lot's test cloud (file-world.ts) is
 * not there, and runs as soon as the two lots are merged. A release that has
 * this lot's stop() without that Push can leave the cloud incomplete.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const merged = existsSync(join(__dirname, "file-world.ts"));
const world = () => import(/* @vite-ignore */ ["./file", "world"].join("-")) as Promise<any>;

async function pushed() {
  const { Cloud, createClient, FOLDER, sha } = await world();
  const cloud = new Cloud();
  const client = await createClient(cloud, "local");
  for (const key of ["A1", "A2", "A3"]) client.add(key, `content of ${key}`);
  await client.engine.pushToCloud();
  /** Listed files whose bytes are not where the list says, and contents gone from the cloud. */
  const incomplete = () => [
    ...Object.entries<any>(cloud.manifest().files)
      .filter(([hash, file]) => sha(cloud.files.get(`${FOLDER}/${file.cloudPath}`)?.data ?? "") !== hash)
      .map(([, file]) => file.cloudPath),
    ...["A1", "A2", "A3"].filter(key => !cloud.hashes().has(sha(`content of ${key}`))),
  ];
  return { cloud, client, incomplete };
}

describe.skipIf(!merged)("with upload-first Push", () => {
  it("U-02: stop() at any request of a Push leaves the cloud complete", async () => {
    const whole = await pushed();
    whole.cloud.resetCount();
    await whole.client.engine.pushToCloud();
    const requests = whole.cloud.requests;
    expect(requests).toBeGreaterThan(5);

    for (let at = 1; at <= requests; at++) {
      const { cloud, client, incomplete } = await pushed();
      cloud.resetCount();
      cloud.fault = ({ n }: { n: number }) => {
        if (n === at) return () => { client.engine.stop(); client.monitor.dispose(); };
      };
      await client.engine.pushToCloud().catch(() => {});
      expect(incomplete(), `stop after request ${at} of ${requests}`).toEqual([]);
      expect(Object.keys(cloud.manifest().files), `stop after request ${at}`).toHaveLength(3);
    }
  });

  it("U-01: a size limit never removes a cloud copy", async () => {
    const { client, incomplete, cloud } = await pushed();
    client.prefs.set("extensions.zotcloud.maxAttachmentSize", 4);
    await client.engine.pushToCloud();
    expect(incomplete()).toEqual([]);
    expect(Object.keys(cloud.manifest().files)).toHaveLength(3);
  });

  it("F-09: stop() during Force full sync ends as cancelled, not as an error", async () => {
    const { Cloud, createClient } = await world();
    const cloud = new Cloud();
    const client = await createClient(cloud, "local");
    for (const key of ["A1", "A2", "A3"]) client.add(key, `content of ${key}`);
    const log = (globalThis as any).Zotero.log as ReturnType<typeof vi.fn>;
    cloud.fault = ({ op, path }: { op: string; path: string }) => {
      if (op === "PUT" && path.endsWith(".pdf") && !client.engine.stopped) {
        return () => { client.engine.stop(); log.mockClear(); };
      }
    };
    await expect(client.engine.forceFullSync()).rejects.toMatchObject({ name: "TransferCancelledError" });
    expect(log.mock.calls.filter(call => String(call[0]).includes("ERROR"))).toEqual([]);
  });
});
