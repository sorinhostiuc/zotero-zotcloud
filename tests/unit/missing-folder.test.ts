import { beforeEach, describe, expect, it } from "vitest";
import { Client, Cloud, createClient, FOLDER } from "./file-world";

let cloud: Cloud;
let client: Client;

beforeEach(async () => {
  cloud = new Cloud();
  cloud.dirs = new Set([FOLDER]);
  cloud.put(`${FOLDER}/manifest.json`, JSON.stringify({ vectorClock: { ghost: 3, peer: 1 }, devices: {} }));
  cloud.put(`${FOLDER}/changelog/peer/5-a.json`, JSON.stringify([{
    id: "e", deviceId: "peer", timestamp: 5, vectorClock: { peer: 1 }, type: "add",
    entityType: "item", entityKey: "K", libraryID: 1, data: { fields: { itemType: "attachment" }, attachmentPath: "storage:K.pdf" },
  }]));
  client = await createClient(cloud, "me");
});

describe("a manifest naming a device without a changelog folder (G-01, D-04)", () => {
  it("still applies the other devices' changes", async () => {
    await client.sync();
    expect([...client.items.keys()]).toEqual(["K"]);
    expect(client.monitor.getState().notices.filter((n: any) => n.key.startsWith("sync:"))).toEqual([]);
  });

  it("does not treat another listing failure as an empty folder", async () => {
    cloud.fault = ({ op, path }) => { if (op === "LIST" && path.endsWith("/changelog/ghost")) throw new Error("503"); };
    await client.sync();
    expect(client.engine.state.status).toBe("error");
    cloud.fault = () => {};
    await client.sync();
    expect(client.engine.state.status).toBe("idle");
  });
});
