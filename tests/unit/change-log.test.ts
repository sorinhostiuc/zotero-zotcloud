import { afterEach, describe, expect, it } from "vitest";
import { ChangeLog } from "../../src/modules/core/change-log";
import { Client, Cloud, newItem, restoreClock } from "../world/world";
import { oldVersion } from "../world/legacy";

afterEach(restoreClock);
const source = oldVersion("v0.1.11");

describe("the change log 0.1.11 left behind", () => {
  it("is empty for a new installation, and nothing is created in Zotero's database", async () => {
    const client = new Client("A", new Cloud());
    await client.start();
    expect(await ChangeLog.newestTimestamp()).toBe(0);
    expect(await ChangeLog.all()).toEqual([]);
    expect(client.zoteroDB.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'zotcloud%'").all()).toEqual([]);
  });

  it.skipIf(!source)("is read in order, also past a damaged row", async () => {
    const client = new Client("A", new Cloud(), source!);
    await client.start();
    const item = await newItem(client, "book", i => i.setField("title", "one"));
    await newItem(client, "book", i => i.setField("title", "damaged"));
    client.zoteroDB.prepare("UPDATE zotcloudChangeLog SET data = '{' WHERE data LIKE '%damaged%'").run();
    await item.eraseTx();
    const events = await ChangeLog.all();
    expect(events.map(e => [e.type, e.entityKey])).toEqual([["add", item.key], ["delete", item.key]]);
    expect(events[0].data.fields!.title).toBe("one");
    expect(await ChangeLog.newestTimestamp()).toBe(events[1].timestamp);
  });
});
