/**
 * Conflicts: what was changed both here and on another device, with the choices,
 * and what was decided earlier, with Restore. The window opens only from the
 * Tools menu or the toolbar count, never from sync code. Nothing is decided
 * unless a button is clicked, and the version not kept can be brought back.
 */
import type { ConflictChoice, ConflictRecord } from "../core/types";
import type { FileConflict } from "../core/file-state";
import { loadLibraries } from "../core/library-data";
import { computeFileHash } from "../crypto/hashing";
import { transferMonitor } from "../core/transfer-monitor";
import { libraryIDOf, parseRef } from "../core/entity";
import { logError } from "../utils/logger";
import { localize } from "../utils/localize";
import { tr } from "../utils/l10n";
import { getPref, setPref } from "../utils/prefs";

/** A decided file conflict: enough to add the other content next to the item. */
export interface DecidedFile {
  id: string;
  connection: string;
  libraryID: number;
  itemKey: string;
  title: string;
  choice: "local" | "remote";
  /** Content that stopped being the current one. */
  hash: string;
  at: number;
  restored?: boolean;
}

const KEPT_HISTORY = 100;

export function decidedFiles(): DecidedFile[] {
  try {
    return JSON.parse(getPref("decidedFileConflicts") || "[]");
  } catch {
    return [];
  }
}

const saveDecided = (list: DecidedFile[]) =>
  setPref("decidedFileConflicts", JSON.stringify(list.slice(0, KEPT_HISTORY)));

const engine = () => (Zotero.ZotCloud as any).syncEngine;

/** How many conflicts wait for a decision. */
export async function openConflictCount(): Promise<number> {
  const files = await engine()?.listFileConflicts?.() ?? [];
  return ((Zotero.ZotCloud as any).stateManager?.conflictCount || 0) + files.length;
}

let conflictsWindow: any = null;

export function openConflictsWindow(): void {
  if (conflictsWindow && !conflictsWindow.closed) {
    conflictsWindow.focus(); // the user just asked for it
    return;
  }
  conflictsWindow = Zotero.getMainWindow().openDialog(
    "chrome://zotcloud/content/conflicts.xhtml",
    "zotcloud-conflicts",
    "chrome,dialog=no,centerscreen,resizable,width=720,height=560",
    { Zotero },
  );
}

export function closeConflictsWindow(): void {
  if (conflictsWindow && !conflictsWindow.closed) conflictsWindow.close();
  conflictsWindow = null;
}

// --- Values ---

const plain = (html: string) => html.replace(/<\/(p|div|li|h\d)>|<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").trim();

export function formatValue(name: string, value: any): string {
  if (name === "deleted") return tr(value ? "zotcloud-conflict-in-trash" : "zotcloud-conflict-not-in-trash");
  if (value === null || value === undefined || value === "") return tr("zotcloud-conflict-empty");
  if (value === true) return tr("zotcloud-conflict-yes");
  if (name === "note") return plain(String(value));
  if (name === "creators" && Array.isArray(value)) {
    return value.map((c: any) =>
      `${[c.lastName, c.firstName].filter(Boolean).join(", ")} (${c.creatorType})`).join("\n");
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

export function fieldLabel(name: string, label: string): string {
  if (name === "deleted") return tr("zotcloud-conflict-field-trash");
  if (name === "note") return tr("zotcloud-conflict-field-note");
  if (name === "creators") return tr("zotcloud-conflict-field-creators");
  if (name === "parentKey") return tr("zotcloud-conflict-field-parent");
  if (name.startsWith("f:")) {
    try {
      return (Zotero.ItemFields as any).getLocalizedString(name.slice(2)) || label;
    } catch {
      return label;
    }
  }
  return label;
}

/** A parent is stored by its key; show what the user calls it. */
function parentName(record: ConflictRecord, key: any): string | null {
  if (!key) return null;
  const libraryID = libraryIDOf(parseRef(record.entity).lib);
  if (libraryID === null) return null;
  const Z = Zotero as any;
  if (record.entityType === "collection") return Z.Collections.getByLibraryAndKey(libraryID, key)?.name || null;
  const item = Z.Items.getByLibraryAndKey(libraryID, key);
  return item?.getDisplayTitle?.() || item?.getField?.("title") || null;
}

const when = (time: number) => time > 0 ? new Date(time).toLocaleString() : tr("zotcloud-conflict-no-date");

// --- The window ---

/** Called by conflicts.xhtml once it has loaded. */
export function initConflictsWindow(win: Window): void {
  const doc = win.document;
  doc.title = tr("zotcloud-conflicts-title");
  const root = doc.getElementById("conflicts")!;
  const status = doc.getElementById("status")!;
  let shown = "";
  let busy = false;

  const make = (tag: string, text = "", className = "") => {
    const element = doc.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  };

  const table = (record: ConflictRecord) => {
    const element = make("table");
    // The record of a Restore compares what was there with what came back.
    const restored = record.resolution === "restored";
    const head = make("tr");
    for (const text of [
      tr("zotcloud-conflict-column-field"),
      restored ? tr("zotcloud-conflict-column-before") : tr("zotcloud-conflict-column-local", { device: record.local.deviceName }),
      restored ? tr("zotcloud-conflict-column-after") : tr("zotcloud-conflict-column-remote", { device: record.remote.deviceName }),
    ]) {
      const cell = make("th", text);
      cell.setAttribute("scope", "col");
      head.appendChild(cell);
    }
    element.appendChild(head);
    const dates = make("tr", "", "dates");
    const label = make("th", tr("zotcloud-conflict-changed"));
    label.setAttribute("scope", "row");
    dates.append(label, make("td", when(record.local.date)), make("td", when(record.remote.date)));
    if (!restored) element.appendChild(dates);
    for (const field of record.fields) {
      const row = make("tr");
      const name = make("th", fieldLabel(field.name, field.label));
      name.setAttribute("scope", "row");
      const format = (value: any) =>
        (field.name === "parentKey" && parentName(record, value)) || formatValue(field.name, value);
      const remote = [field.remote, ...(field.others || [])].map(format);
      const values = [format(field.local), remote.join(`\n${tr("zotcloud-conflict-or")}\n`)];
      row.appendChild(name);
      for (const value of values) {
        const cell = make("td");
        const box = make("div", value, "value");
        box.setAttribute("tabindex", "0"); // long values scroll, also by keyboard
        cell.appendChild(box);
        row.appendChild(cell);
      }
      element.appendChild(row);
    }
    return element;
  };

  const button = (text: string, describedBy: string, action: () => Promise<string>) => {
    const element = make("button", text) as HTMLButtonElement;
    element.setAttribute("type", "button");
    element.setAttribute("aria-describedby", describedBy);
    element.addEventListener("click", async () => {
      if (busy) return;
      busy = true;
      for (const other of Array.from(root.querySelectorAll("button"))) other.disabled = true;
      status.className = "";
      status.textContent = tr("zotcloud-conflict-working");
      try {
        status.textContent = await action();
      } catch (err) {
        status.className = "error";
        status.textContent = localize((err as { message?: string })?.message || String(err));
        logError("Conflict action failed", err);
      }
      busy = false;
      shown = "";
      await render();
      // The button that had the focus is gone; say where the user is.
      (status as HTMLElement).focus();
    });
    return element;
  };

  const card = (id: string, title: string) => {
    const section = make("section", "", "conflict");
    const heading = make("h2", title);
    heading.id = `conflict-${id}`;
    section.setAttribute("aria-labelledby", heading.id);
    section.appendChild(heading);
    return { section, headingID: heading.id };
  };

  const buttons = (...elements: HTMLElement[]) => {
    const row = make("div", "", "buttons");
    row.append(...elements);
    return row;
  };

  const decide = (record: ConflictRecord, choice: ConflictChoice) => async () => {
    await engine().resolveConflict(record.id, choice);
    return tr("zotcloud-conflict-done");
  };

  const openCard = (record: ConflictRecord) => {
    const { section, headingID } = card(record.id, record.title);
    section.dataset.conflict = record.id;
    section.appendChild(table(record));
    const choices = [
      ["local", "zotcloud-conflict-keep-local"],
      ["remote", "zotcloud-conflict-keep-remote"],
      ...(record.canKeepBoth ? [["both", "zotcloud-conflict-keep-both"]] : []),
    ].map(([choice, key]) => {
      const element = button(tr(key), headingID, decide(record, choice as ConflictChoice));
      element.dataset.choice = choice;
      return element;
    });
    section.appendChild(buttons(...choices));
    return section;
  };

  const decidedCard = (record: ConflictRecord) => {
    const { section, headingID } = card(record.id, record.title);
    section.dataset.decided = record.id;
    section.appendChild(make("p", tr(`zotcloud-conflict-was-${record.resolution || "elsewhere"}`, {
      time: when(record.resolvedAt || 0),
    })));
    section.appendChild(table(record));
    const restore = button(tr("zotcloud-conflict-restore"), headingID, async () => {
      await engine().restoreFromConflict(record.id);
      return tr("zotcloud-conflict-restored");
    });
    restore.dataset.choice = "restore";
    section.appendChild(buttons(restore));
    return section;
  };

  const itemTitle = (libraryID: number, key: string) =>
    (Zotero.Items as any).getByLibraryAndKey(libraryID, key)?.getDisplayTitle?.() || key;
  const serviceName = (key: string) => engine().getConnection?.(key)?.provider?.getName?.() || key;

  /** Size and date of the file as it is on this computer. */
  const localFile = async (file: FileConflict) => {
    const item = (Zotero.Items as any).getByLibraryAndKey(file.libraryID, file.itemKey);
    const path = item && await item.getFilePathAsync();
    if (!path) return "";
    const stat = await IOUtils.stat(path);
    return tr("zotcloud-conflict-file-local", {
      device: (Zotero.ZotCloud as any).stateManager.getDeviceName(),
      size: ((stat.size || 0) / 1024).toFixed(1),
      time: when(Number(stat.lastModified) || 0),
    });
  };

  const resolveFile = (file: FileConflict, title: string, choice: "local" | "remote" | "both") => async () => {
    let replaced = file.remoteHash;
    if (choice === "remote") {
      const item = (Zotero.Items as any).getByLibraryAndKey(file.libraryID, file.itemKey);
      const path = item && await item.getFilePathAsync();
      replaced = path ? await computeFileHash(path) : file.localHash;
    }
    await engine().resolveFileConflict(file.id, choice);
    if (choice !== "both") {
      saveDecided([{
        id: file.id, connection: file.connection, libraryID: file.libraryID, itemKey: file.itemKey,
        title, choice, hash: replaced, at: Date.now(),
      }, ...decidedFiles()]);
    }
    return tr("zotcloud-conflict-done");
  };

  const fileCard = async (file: FileConflict) => {
    const title = itemTitle(file.libraryID, file.itemKey);
    const { section, headingID } = card(file.id, title);
    section.dataset.conflict = file.id;
    section.appendChild(make("p", await localFile(file).catch(() => "")));
    section.appendChild(make("p", tr("zotcloud-conflict-file-cloud", {
      connection: serviceName(file.connection), time: when(file.createdAt),
    })));
    section.appendChild(buttons(...(["local", "remote", "both"] as const).map((choice) => {
      const element = button(tr(`zotcloud-conflict-keep-${choice}`), headingID, resolveFile(file, title, choice));
      element.dataset.choice = choice;
      return element;
    })));
    return section;
  };

  const decidedFileCard = (file: DecidedFile) => {
    const { section, headingID } = card(file.id, file.title);
    section.dataset.decided = file.id;
    section.appendChild(make("p", tr(`zotcloud-conflict-file-was-${file.choice}`, { time: when(file.at) })));
    if (file.restored) {
      section.appendChild(make("p", tr("zotcloud-conflict-file-added")));
      return section;
    }
    const restore = button(tr("zotcloud-conflict-restore-file"), headingID, async () => {
      const item = (Zotero.Items as any).getByLibraryAndKey(file.libraryID, file.itemKey);
      const connection = engine().getConnection(file.connection);
      if (!item || !connection) throw new Error(tr("zotcloud-conflict-file-unavailable"));
      transferMonitor.resume(); // explicit user action
      await connection.attachmentSync.addAsSeparateItem(item, file.hash);
      saveDecided(decidedFiles().map(entry => entry.id === file.id ? { ...entry, restored: true } : entry));
      return tr("zotcloud-conflict-file-added");
    });
    restore.dataset.choice = "restore";
    section.appendChild(buttons(restore));
    return section;
  };

  const group = (id: string, title: string, cards: HTMLElement[]) => {
    if (!cards.length) return [];
    const heading = make("h1", `${title} (${cards.length})`);
    heading.id = id;
    return [heading, ...cards];
  };

  const render = async () => {
    if (busy) return;
    const current = engine();
    await loadLibraries([...await current.listFileConflicts?.() ?? [], ...decidedFiles()].map(file => file.libraryID))
      .catch(err => logError("Could not load the library of a file conflict", err));
    const open: ConflictRecord[] = await current.listConflicts();
    const resolved: ConflictRecord[] = await current.listConflicts({ resolved: true });
    const files: FileConflict[] = await current.listFileConflicts?.() ?? [];
    const decided = decidedFiles();
    // Redrawn only when the lists change, so that focus and scrolling stay.
    const signature = JSON.stringify([
      open.map(c => [c.id, c.fields]), resolved.map(c => c.id), files.map(f => f.id), decided.map(f => [f.id, f.restored]),
    ]);
    if (signature === shown || busy) return;
    const fileCards = await Promise.all(files.map(fileCard));
    shown = signature;
    const content = [
      ...group("open", tr("zotcloud-conflicts-open"), [...open.map(openCard), ...fileCards]),
      ...group("decided", tr("zotcloud-conflicts-decided"),
        [...resolved.map(decidedCard), ...decided.map(decidedFileCard)]),
    ];
    if (!open.length && !files.length) content.unshift(make("p", tr("zotcloud-conflicts-none")));
    root.replaceChildren(...content);
  };

  const refresh = () => render().catch((err) => {
    status.className = "error";
    status.textContent = localize((err as { message?: string })?.message || String(err));
    logError("Could not list conflicts", err);
  });
  const timer = setInterval(refresh, 3000);
  win.addEventListener("unload", () => clearInterval(timer));
  win.addEventListener("keydown", (event: any) => { if (event.key === "Escape") win.close(); });
  refresh();
}
