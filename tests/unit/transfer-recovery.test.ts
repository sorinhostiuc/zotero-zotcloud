import { beforeEach, describe, expect, it } from "vitest";
import { bytes, changed, Client, Cloud, createClient, FOLDER, LIST, sha } from "./file-world";

let cloud: Cloud;
let a: Client;
beforeEach(async () => {
  cloud = new Cloud();
  a = await createClient(cloud, "local");
});

/** Files another device uploaded; owners[0] names the file. */
const peerFiles = (...groups: string[][]) => {
  const files: any = {};
  for (const owners of groups) {
    const data = bytes(`peer ${owners[0]}`);
    cloud.put(`${FOLDER}/attachments/${owners[0]}.pdf`, data);
    files[sha(data)] = {
      originalName: `${owners[0]}.pdf`, size: data.length, extension: ".pdf",
      cloudPath: `attachments/${owners[0]}.pdf`, itemKey: owners[0], itemKeys: owners,
    };
  }
  cloud.put(LIST, JSON.stringify({ files }));
  cloud.put(`${FOLDER}/manifest.json`, JSON.stringify({ vectorClock: { peer: 1 }, devices: { peer: {} } }));
};
const isUploaded = (content: string) =>
  !!cloud.manifest().files[sha(content)] && cloud.hashes().has(sha(content));

describe("cancel never leaves the cloud incomplete", () => {
  it("E-07: cancel while Force full sync downloads is reported with counts; the rest stays queued", async () => {
    a.add("LOCAL1", "one");
    for (const key of ["PEER1", "PEER2", "PEER3", "PEER4", "PEER5"]) a.add(key);
    peerFiles(["PEER1"], ["PEER2"], ["PEER3"], ["PEER4"], ["PEER5"]);
    cloud.fault = ({ op, path }) => { if (op === "GET" && path.endsWith("PEER1.pdf")) a.monitor.cancel(); };
    await expect(a.engine.forceFullSync()).rejects.toMatchObject({
      name: "TransferCancelledError", message: expect.stringMatching(/Cancelled: \d of 5 files not downloaded/),
    });
    expect(a.engine.state.status).toBe("idle");
    expect(a.downloads().length).toBeGreaterThan(0);

    cloud.fault = () => {};
    await a.sync();
    for (const key of ["PEER1", "PEER2", "PEER3", "PEER4", "PEER5"]) expect(a.file(key)).toBe(`peer ${key}`);
  });

  it("E-07: cancel while Pull downloads is not a success", async () => {
    a.add("P1", "x"); await changed(a, "P1"); await a.sync(); await a.engine.pushToCloud();
    const b = await createClient(cloud, "other");
    cloud.fault = ({ op, path }) => { if (op === "GET" && path.endsWith(".pdf")) b.monitor.cancel(); };
    await expect(b.engine.pullFromCloud()).rejects.toThrow("Cancelled: 1 of 1 files not downloaded");
  });

  it("plugin shutdown during Push local → Cloud sends nothing more and is not a success", async () => {
    for (const key of ["A1", "A2", "A3"]) a.add(key, key);
    peerFiles(["P1"]);
    let stoppedAt = 0;
    cloud.fault = ({ op, path, n }) => {
      if (op === "PUT" && path.endsWith(".pdf") && !stoppedAt) {
        return () => { stoppedAt = n; a.engine.stop(); a.monitor.dispose(); };
      }
    };
    await expect(a.engine.pushToCloud()).rejects.toThrow();
    // Requests that were already on their way may finish; no new one starts.
    expect(cloud.requests - stoppedAt).toBeLessThanOrEqual(3);
    expect(a.engine.stopped).toBe(true);
    expect(cloud.hashes().has(sha("peer P1"))).toBe(true);
    expect(cloud.log.filter(l => l.startsWith("DELETE"))).toEqual([]);
  });
});

it("a second Push local → Cloud leaves the files complete", async () => {
  for (const key of ["A1", "A2"]) a.add(key, key);
  await a.engine.pushToCloud();
  await a.engine.pushToCloud();
  expect(isUploaded("A1") && isUploaded("A2")).toBe(true);
  expect(cloud.paths(".pdf")).toHaveLength(2);
});

it("the queue survives disconnecting and reconnecting the provider", async () => {
  a.add("P1");
  peerFiles(["P1"]);
  cloud.fault = ({ op, path }) => { if (op === "GET" && path.endsWith("P1.pdf")) throw new a.modules.errors.PermanentError("no"); };
  await a.engine.forceFullSync();
  expect(a.downloads()).toHaveLength(1);
  a.engine.removeProvider("webdav");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(a.downloads()).toHaveLength(1);
  expect(a.monitor.getState().failures).toEqual([]);
});

it("a failure disappears when its item is deleted", async () => {
  a.add("GONE");
  peerFiles(["GONE"]);
  cloud.fault = ({ op, path }) => { if (op === "GET" && path.endsWith("GONE.pdf")) throw new a.modules.errors.PermanentError("no"); };
  await a.engine.forceFullSync();
  await a.engine.showPendingFailures();
  expect(a.monitor.getState().failures).toHaveLength(1);
  a.items.delete("GONE");
  await a.sync({ manual: true, retryFailed: true });
  expect(a.monitor.getState().failures).toEqual([]);
  expect(a.downloads()).toHaveLength(0);
});

it("files not downloaded yet survive Push local → Cloud", async () => {
  a.add("LOCAL1", "one");
  a.add("P1");
  peerFiles(["P1"]);
  await a.engine.pushToCloud();
  expect(cloud.paths("P1.pdf")).toHaveLength(1);
  await a.engine.forceFullSync();
  expect(a.file("P1")).toBe("peer P1");
});

it("E-08: a refused Delete cloud data is an error and does not wipe the manifest later", async () => {
  a.add("P1");
  peerFiles(["P1"]);
  await a.sync();
  cloud.fault = ({ op }) => { if (op === "DELETE") throw new a.modules.errors.PermanentError("HTTP 403"); };
  await expect(a.engine.deleteAllCloudData()).rejects.toThrow("could not be removed");
  cloud.fault = () => {};
  a.add("NEW", "new");
  await a.engine.getAttachmentSync().uploadAttachment(a.items.get("NEW"));
  expect(Object.keys(cloud.manifest().files)).toHaveLength(2);
});
