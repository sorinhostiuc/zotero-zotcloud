/** The conflicts window on the real engine: notes, collections, parents, and how it reads to a keyboard. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  change, Client, Cloud, connect, newCollection, newItem, restoreClock, sync,
} from "../world/world";

afterEach(restoreClock);

async function pair() {
  const cloud = new Cloud();
  const a = new Client("A", cloud), b = new Client("B", cloud);
  await a.start(); await b.start();
  return { a, b };
}

async function linked(a: Client, b: Client) {
  await connect(a); await connect(b);
}

/** B edits first, A syncs, then B: the conflict is on B. */
async function exchange(a: Client, b: Client) {
  await sync(a); await sync(b); await sync(a);
}

const buttons = (selector = "") => Array.from(document.querySelectorAll<HTMLButtonElement>(`${selector} button`));
const cards = () => Array.from(document.querySelectorAll<HTMLElement>("[data-conflict]"));
async function until(done: () => unknown) {
  for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(done()).toBeTruthy();
}

const closed = vi.fn();
let keydown: (event: any) => void;

async function show(client: Client) {
  client.use();
  client.zotero.ZotCloud = { syncEngine: client.app.engine, stateManager: client.app.state };
  document.body.innerHTML = '<div id="status" role="status" tabindex="-1"></div><div id="conflicts"></div>';
  const { initConflictsWindow } = await import("../../src/modules/ui/conflicts-window");
  initConflictsWindow({
    document, close: closed,
    addEventListener: (type: string, listener: any) => { if (type === "keydown") keydown = listener; },
  } as any);
  await until(() => cards().length);
}

async function choose(choice: string) {
  buttons("[data-conflict]").find(b => b.dataset.choice === choice)!.click();
  await until(() => document.getElementById("status")!.textContent!.startsWith("Done"));
}

describe("conflicts window on the real engine", () => {
  it("note: shows the text without markup and takes the cloud's", async () => {
    const { a, b } = await pair();
    const note = await newItem(a, "note", n => n.setNote("<p>start</p>"));
    await linked(a, b);
    await change(a, note, n => n.setNote("<p>written on <b>A</b></p>"));
    await change(b, b.item(note.key), n => n.setNote("<p>written on <b>B</b></p>"));
    await exchange(a, b);
    await show(a);
    expect(cards()[0].textContent).toContain("Note");
    expect(cards()[0].textContent).toContain("written on B");
    expect(cards()[0].textContent).not.toContain("<b>");
    await choose("remote");
    expect(a.item(note.key).getNote()).toBe("<p>written on <b>B</b></p>");
  });

  it("collection: Keep both leaves the two names", async () => {
    const { a, b } = await pair();
    const collection = await newCollection(a, "Start");
    await linked(a, b);
    await change(a, collection, c => { c.name = "Name from A"; });
    await change(b, b.collection(collection.key), c => { c.name = "Name from B"; });
    await exchange(a, b);
    await show(a);
    expect(cards()[0].textContent).toMatch(/Name from A[^]*Name from B/);
    await choose("both");
    const names = Object.values(a.view().collections).map((c: any) => c.name).sort();
    expect(names).toEqual(["Name from A", "Name from B (Computer B)"]);
  });

  it("note moved under two parents: the parents are named, not their keys", async () => {
    const { a, b } = await pair();
    const one = await newItem(a, "book", i => i.setField("title", "First book"));
    const two = await newItem(a, "book", i => i.setField("title", "Second book"));
    const three = await newItem(a, "book", i => i.setField("title", "Third book"));
    const note = await newItem(a, "note", n => { n.setNote("<p>n</p>"); n.parentKey = one.key; });
    await linked(a, b);
    await change(a, note, n => { n.parentKey = two.key; });
    await change(b, b.item(note.key), n => { n.parentKey = three.key; });
    await exchange(a, b);
    await show(a);
    expect(cards()[0].textContent).toMatch(/Parent item[^]*Second book[^]*Third book/);
    expect(cards()[0].textContent).not.toContain(three.key);
    await choose("remote");
    expect(a.item(note.key).parentKey).toBe(three.key);
  });

  it("collection moved under two parents: the parents are named", async () => {
    const { a, b } = await pair();
    const one = await newCollection(a, "Archive");
    const two = await newCollection(a, "Drafts");
    const moved = await newCollection(a, "Moved");
    await linked(a, b);
    await change(a, moved, c => { c.parentKey = one.key; });
    await change(b, b.collection(moved.key), c => { c.parentKey = two.key; });
    await exchange(a, b);
    await show(a);
    expect(cards()[0].textContent).toMatch(/Parent item[^]*Archive[^]*Drafts/);
  });

  it("parent deleted on one side, its note changed on the other: one decision covers both", async () => {
    const { a, b } = await pair();
    const book = await newItem(a, "book", i => i.setField("title", "Kept or not"));
    const note = await newItem(a, "note", n => { n.setNote("<p>n</p>"); n.parentKey = book.key; });
    await linked(a, b);
    await change(a, book, i => { i.deleted = true; });
    await change(b, b.item(book.key), i => i.setField("title", "Changed on B"));
    await change(b, b.item(note.key), n => n.setNote("<p>changed on B</p>"));
    await exchange(a, b);
    await sync(b);
    await show(b);
    const open = await b.app.engine.listConflicts();
    expect(cards()).toHaveLength(open.length);
    expect(cards().some(card => /Trash/.test(card.textContent!))).toBe(true);
    expect(buttons("[data-conflict]").map(x => x.dataset.choice)).not.toContain("both");
    while (cards().length) {
      const before = cards().length;
      await choose("local");
      await until(() => cards().length < before);
    }
    expect(await b.app.engine.listConflicts()).toEqual([]);
  });

  it("keyboard and screen reader: names, order, status, Escape", async () => {
    const { a, b } = await pair();
    const item = await newItem(a, "book", i => i.setField("title", "T"));
    await linked(a, b);
    await change(a, item, i => i.setField("title", "from A"));
    await change(b, b.item(item.key), i => i.setField("title", "from B"));
    await exchange(a, b);
    await show(a);

    const card = cards()[0];
    const heading = document.getElementById(card.getAttribute("aria-labelledby")!)!;
    expect(heading.textContent).toBe("from A");
    // Tab follows the page: the two values, then the choices; nothing reorders them.
    const focusable = Array.from(card.querySelectorAll<HTMLElement>("button, [tabindex]"));
    expect(focusable.map(e => e.dataset.choice || e.className)).toEqual(["value", "value", "local", "remote", "both"]);
    expect(card.querySelectorAll("[tabindex]:not([tabindex='0'])")).toHaveLength(0);
    for (const button of buttons("[data-conflict]")) {
      expect(button.tagName.toLowerCase()).toBe("button"); // Enter and Space work by themselves
      expect(button.type).toBe("button");
      expect(button.textContent).not.toBe("");
      expect(button.getAttribute("aria-describedby")).toBe(heading.id);
    }
    expect(Array.from(card.querySelectorAll("th")).every(th => th.getAttribute("scope"))).toBe(true);
    expect(readFileSync(join(__dirname, "../../addon/chrome/content/conflicts.xhtml"), "utf8"))
      .toMatch(/id="status" role="status" tabindex="-1"/);

    await choose("local");
    await until(() => document.activeElement === document.getElementById("status"));
    keydown({ key: "Enter" });
    expect(closed).not.toHaveBeenCalled();
    keydown({ key: "Escape" });
    expect(closed).toHaveBeenCalled();
  });
});
