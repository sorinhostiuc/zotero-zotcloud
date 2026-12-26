import { afterEach, expect, it } from "vitest";
import { change, Client, Cloud, connect, newItem, restoreClock, sync } from "../world/world";

/**
 * Times of a large library, without Zotero. Saving, queries and requests give
 * way to the event loop once, as in Zotero, so the longest stall is the
 * longest piece of work of the add-on itself.
 *   TIMING=3000 [WORLD_SOURCE=v0.1.11] npx vitest run large-library
 */
afterEach(restoreClock);

const size = Number(process.env.TIMING || 0);
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function giveWay(client: Client): void {
  client.onRequest = turn as any;
  const zotero = client.zotero;
  for (const [owner, name] of [[zotero.Item.prototype, "saveTx"], [zotero.Collection.prototype, "saveTx"]] as const) {
    const real = owner[name];
    owner[name] = async function (...args: any[]) { await turn(); return real.apply(this, args); };
  }
  client.giveWay = turn;
  // The search through all items is the test's, not Zotero's.
  const find = client.item, found = new Map<string, any>();
  client.item = function (key, libraryID = 1) {
    const id = `${libraryID}/${key}`, known = found.get(id);
    if (known && this.items.get(known.id) === known) return known;
    const item = found.size < this.items.size ? find.call(this, key, libraryID) : null;
    if (item) found.set(id, item);
    return item;
  };
}

it.runIf(size)(`${size} items`, async () => {
  const cloud = new Cloud();
  const a = new Client("A", cloud), b = new Client("B", cloud);
  await a.start(); await b.start();
  a.use();
  const items: any[] = [];
  for (let i = 0; i < size; i++) items.push(await newItem(a, "journalArticle", item => {
    item.setField("title", `Synthetic article number ${i}`);
    item.setField("date", "2001-02-03"); item.setField("volume", String(i % 90));
    item.setField("abstractNote", "Lorem ipsum dolor sit amet. ".repeat(40));
    item.setCreators(Array.from({ length: 4 }, (_, n) => ({ lastName: `Author${i}-${n}`, firstName: "A", creatorType: "author" })));
    item.setTags([{ tag: `t${i % 50}` }, { tag: `u${i % 7}` }]);
  }));
  cloud.put("/ZotCloud/attachments/_manifest.json", JSON.stringify({ files: {} }));
  giveWay(a); giveWay(b);

  const rows: string[] = [];
  const measure = async (what: string, client: Client, work: () => Promise<any>) => {
    client.use();
    const requests = client.requests, start = performance.now();
    let last = start, stall = 0, running = true;
    const beat = () => { const now = performance.now(); stall = Math.max(stall, now - last); last = now; if (running) setImmediate(beat); };
    beat();
    await work();
    running = false;
    stall = Math.max(stall, performance.now() - last);
    rows.push(`${what.padEnd(28)} ${(performance.now() - start).toFixed(0).padStart(7)} ms  stall ${stall.toFixed(0).padStart(5)} ms  requests ${client.requests - requests}`);
  };
  await measure("connect, first computer", a, () => connect(a));
  await measure("connect, second computer", b, () => connect(b));
  await measure("sync, nothing new", a, () => sync(a));
  await measure("sync, nothing new, again", a, () => sync(a));
  await change(a, items[5], i => i.setField("title", "new title"));
  await measure("sync, one edit", a, () => sync(a));
  await measure("receive one edit", b, () => sync(b));
  await measure("Force full sync", a, () => a.app.engine.forceFullSync());
  await measure("receive after Force", b, () => sync(b));
  for (const item of items) await change(a, item, i => i.setField("extra", "x"));
  await measure("sync, every item edited", a, () => sync(a));
  await measure("receive every item", b, () => sync(b));
  await measure("Pull", b, () => b.app.engine.pullFromCloud());
  process.stderr.write(`\n${process.env.WORLD_SOURCE || "this version"}, ${size} items\n${rows.join("\n")}\n`);
  if (!process.env.WORLD_SOURCE) expect(Object.keys(b.view().items)).toHaveLength(size);
}, 600_000);
