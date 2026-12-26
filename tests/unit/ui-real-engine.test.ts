/**
 * The buttons on the real engine and the in-memory cloud: a fake engine accepts
 * a call with an argument missing, the engine then quietly does less (U-12).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { appendFileActions, prepareDelete, preparePush } from "../../src/modules/ui/file-actions";
import { Client, Cloud, createClient, Fault, FOLDER, sha } from "./file-world";

let cloud: Cloud;
const byId = <T = HTMLButtonElement>(id: string) => document.getElementById(id) as unknown as T;
const action = (name: string) => document.querySelector<HTMLButtonElement>(`[data-action=${name}]`)!;
async function until(done: () => unknown) {
  for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(done()).toBeTruthy();
}
const status = () => byId<HTMLElement>("zotcloud-files-status").textContent!;
const general = { title: "t", action: "go", targets: [], summary: "s", groups: [], irreversible: "i" };

async function open(client: Client) {
  client.use();
  document.body.innerHTML = '<div id="root"></div>';
  appendFileActions(byId<HTMLElement>("root"), document, client.engine, (label) => {
    const button = document.createElement("button");
    button.textContent = label;
    return button;
  }, { push: async () => {}, delete: async () => {} });
}

/** A Push that dies after its snapshot is up and before it is published. */
async function interrupted() {
  let a = await createClient(cloud, "devA");
  a.add("A1", "one");
  await a.engine.pushToCloud();
  cloud.fault = ({ op, path }) => {
    if (op === "PUT" && path === `${FOLDER}/manifest.json`) { a.kill(); throw new Error("killed"); }
  };
  await a.engine.pushToCloud().catch(() => {});
  cloud.fault = () => {};
  a = await a.restart();
  const [op] = await a.engine.listInterruptedOperations();
  const left = op.data.created.filter((path: string) => cloud.files.has(path)).sort();
  expect(left.length).toBeGreaterThan(1);
  await open(a);
  await until(() => action("abandon"));
  return { a, left };
}

async function abandon() {
  action("abandon").click();
  await until(() => byId("zotcloud-confirm"));
  return byId<HTMLElement>("zotcloud-confirm").textContent!;
}

beforeEach(() => { cloud = new Cloud(); });

describe("Abandon on the real engine (U-12)", () => {
  it("removes what it listed, says so, and forgets the operation", async () => {
    const { a, left } = await interrupted();
    const before = cloud.paths();
    const listed = await abandon();
    for (const path of left) expect(listed).toContain(path);
    expect(cloud.paths()).toEqual(before);
    byId("zotcloud-confirm-accept").click();
    await until(() => status().includes("Abandoned"));
    expect(cloud.paths()).toEqual(before.filter(path => !left.includes(path)));
    expect(status()).toContain(`Removed from the cloud (${left.length})`);
    expect(await a.engine.listInterruptedOperations()).toEqual([]);
  });

  it("Cancel removes nothing and keeps the operation", async () => {
    const { a } = await interrupted();
    const before = cloud.paths();
    await abandon();
    byId("zotcloud-confirm-cancel").click();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(cloud.paths()).toEqual(before);
    expect(await a.engine.listInterruptedOperations()).toHaveLength(1);
  });

  it("reports what could not be removed, keeps the operation, and can be run again", async () => {
    const { a, left } = await interrupted();
    let deletes = 0;
    const second: Fault = ({ op }) => { if (op === "DELETE" && ++deletes === 2) throw new Error("HTTP 500"); };
    cloud.fault = second;
    await abandon();
    byId("zotcloud-confirm-accept").click();
    await until(() => status().includes("Could not remove"));
    expect(status()).toContain("Removed from the cloud (1)");
    expect(status()).toContain("HTTP 500");
    expect(status()).not.toContain("Abandoned");
    expect(left.filter((path: string) => cloud.files.has(path))).toHaveLength(left.length - 1);
    expect(await a.engine.listInterruptedOperations()).toHaveLength(1);

    cloud.fault = () => {};
    await until(() => action("abandon") && !action("abandon").disabled);
    await abandon();
    byId("zotcloud-confirm-accept").click();
    await until(() => status().includes("Abandoned"));
    expect(left.filter((path: string) => cloud.files.has(path))).toEqual([]);
    expect(await a.engine.listInterruptedOperations()).toEqual([]);
  });
});

describe("the other file buttons on the real engine", () => {
  // Another device may be about to use them: the engine marks, a later cleanup erases.
  it.each([true, false])("Push marks the files only in the cloud for removal only if ticked (%s)", async (tickIt) => {
    const a = await createClient(cloud, "devA");
    a.add("A1", "one");
    a.add("A2", "two");
    await a.engine.pushToCloud();
    a.items.delete("A2");
    const prepared = preparePush(document, a.engine, general);
    await until(() => byId("zotcloud-confirm-option"));
    expect(byId<HTMLElement>("zotcloud-confirm").textContent).toContain("A2.pdf");
    if (tickIt) byId("zotcloud-confirm-option").click();
    byId("zotcloud-confirm-accept").click();
    await (await prepared)!();
    expect(!!cloud.manifest().files[sha("two")].removedAt).toBe(tickIt);
    expect(cloud.manifest().files[sha("one")].removedAt).toBeUndefined();
  });

  it("Delete erases exactly the listed files", async () => {
    const a = await createClient(cloud, "devA");
    a.add("A1", "one");
    await a.engine.pushToCloud();
    cloud.put(`${FOLDER}/mine.txt`, "not ZotCloud's");
    const prepared = prepareDelete(document, a.engine, general);
    await until(() => byId("zotcloud-confirm"));
    byId("zotcloud-confirm-accept").click();
    await (await prepared)!();
    expect(cloud.paths()).toEqual([`${FOLDER}/mine.txt`]);
  });

  it("Download selected brings back the missing file", async () => {
    const a = await createClient(cloud, "devA");
    a.add("A1", "one");
    a.add("A2", "two");
    await a.engine.pushToCloud();
    a.disk.delete("/data/storage/A1/A1.pdf");
    await open(a);
    byId("zotcloud-missing-show").click();
    await until(() => document.querySelector("#zotcloud-files input") || status());
    document.querySelector<HTMLInputElement>("#zotcloud-files input")!.click();
    byId("zotcloud-missing-recover").click();
    await until(() => status().startsWith("Downloaded 1 of 1"));
    expect(a.file("A1")).toBe("one");
  });
});
