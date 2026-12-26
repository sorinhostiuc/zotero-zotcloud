import { StateManager } from "../core/state-manager";
import { SyncEngine } from "../core/sync-engine";
import { transferMonitor } from "../core/transfer-monitor";
import { localize } from "../utils/localize";
import { tr } from "../utils/l10n";
import { logError } from "../utils/logger";
import { openProgressWindow } from "./progress-window";
import { openConflictCount, openConflictsWindow } from "./conflicts-window";

/**
 * Toolbar sync status badge.
 * Shows sync state (green/blue/amber/red) in Zotero's toolbar,
 * following ZotCloud_Mockup_MainWindow.html design.
 *
 * Each main window gets its own badge, in every items toolbar it has: Zotero 11
 * builds one per library tab, at any time after the window has loaded.
 */

const CONTAINER_ID = "zotcloud-toolbar-container";
const TOOLBARS = ".zotero-items-toolbar, #zotero-items-toolbar";
const REFRESH_MS = 1000;
const COMPACT_BELOW_PX = 1300;

/** Returns the function that removes this window's badges and timers. */
export function initToolbar(win: Window): () => void {
  const doc = win.document;
  const refresh = () => {
    addMissingBadges(doc);
    for (const container of Array.from(doc.querySelectorAll(`#${CONTAINER_ID}`))) {
      updateBadge(win, container as HTMLElement);
    }
  };
  refresh();
  const timer = setInterval(refresh, REFRESH_MS);
  const unsubscribe = transferMonitor.subscribe(refresh);
  const count = () => {
    openConflictCount().then((found) => {
      for (const element of Array.from(doc.querySelectorAll<HTMLElement>(".zotcloud-conflicts"))) {
        set(element, "hidden", found === 0);
        if (!found) continue;
        const label = tr("zotcloud-toolbar-conflicts", { count: found });
        set(element, "textContent", `\u21c4 ${found}`);
        set(element, "title", label);
        element.setAttribute("aria-label", label);
      }
    }).catch(err => logError("Could not count conflicts", err));
  };
  count();
  const countTimer = setInterval(count, 3000);

  return () => {
    clearInterval(timer);
    unsubscribe();
    clearInterval(countTimer);
    for (const container of Array.from(doc.querySelectorAll(`#${CONTAINER_ID}`))) {
      container.remove();
    }
  };
}

function addMissingBadges(doc: Document): void {
  let toolbars = Array.from(doc.querySelectorAll(TOOLBARS));
  const fallback = doc.getElementById("zotero-toolbar");
  if (!toolbars.length && fallback) toolbars = [fallback];
  for (const toolbar of toolbars) {
    if (!toolbar.querySelector(`#${CONTAINER_ID}`)) addBadge(doc, toolbar);
  }
}

function part(doc: Document, tag: string, id: string, style: string): HTMLElement {
  const element = doc.createElement(tag);
  element.id = id;
  element.className = id;
  element.style.cssText = style;
  return element;
}

function addBadge(doc: Document, toolbar: Element): void {
  const badge = part(doc, "div", "zotcloud-sync-badge",
    "display:flex;align-items:center;gap:6px;padding:4px 10px;" +
    "border-radius:6px;cursor:pointer;margin-left:8px;font-size:12px;font-weight:500;" +
    "white-space:nowrap;");
  badge.setAttribute("role", "button");
  badge.setAttribute("tabindex", "0");

  badge.appendChild(part(doc, "span", "zotcloud-status-dot",
    "width:8px;height:8px;border-radius:50%;flex-shrink:0;"));
  badge.appendChild(part(doc, "span", "zotcloud-status-text", "font-size:12px;"));
  badge.appendChild(part(doc, "span", "zotcloud-sync-meta",
    "font-size:11px;color:#5c5c5c;margin-left:4px;"));

  // Click to sync
  const sync = () => (Zotero.ZotCloud as any).syncEngine?.syncNow({ manual: true });
  badge.addEventListener("click", sync);
  badge.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    sync();
  });

  // Details on demand: progress, journal, errors, cancel
  const details = part(doc, "button", "zotcloud-details",
    "flex-shrink:0;margin-left:4px;padding:2px 8px;border:1px solid #c0c0b8;border-radius:6px;" +
    "background:transparent;color:inherit;cursor:pointer;");
  details.textContent = "\u22ef";
  details.title = tr("zotcloud-toolbar-details");
  details.setAttribute("aria-label", tr("zotcloud-toolbar-details"));
  details.addEventListener("click", () => openProgressWindow());

  // Only a count; the list opens when this is clicked.
  const conflicts = part(doc, "button", "zotcloud-conflicts",
    "flex-shrink:0;margin-left:4px;padding:2px 8px;border:1px solid #ba7517;border-radius:6px;" +
    "background:#faeeda;color:#854f0b;cursor:pointer;");
  conflicts.hidden = true;
  conflicts.addEventListener("click", () => openConflictsWindow());

  const container = part(doc, "div", CONTAINER_ID, "display:flex;align-items:center;flex-shrink:0;");
  container.appendChild(badge);
  container.appendChild(details);
  container.appendChild(conflicts);
  // Before the search field: at the end it is cut off when the window is narrow.
  const search = toolbar.querySelector("#zotero-tb-search-spinner, .zotero-tb-search-spinner");
  if (search?.parentNode === toolbar) toolbar.insertBefore(container, search);
  else toolbar.appendChild(container);
}

const COLORS = {
  green: { dot: "#1d9e75", text: "#0f6e56", background: "#e1f5ee", border: "#0f6e56" },
  blue: { dot: "#378add", text: "#185fa5", background: "#e6f1fb", border: "#378add" },
  amber: { dot: "#ba7517", text: "#854f0b", background: "#faeeda", border: "#ba7517" },
  red: { dot: "#a32d2d", text: "#a32d2d", background: "#fcebeb", border: "#a32d2d" },
  grey: { dot: "#8a8a85", text: "#4a4a46", background: "#eeeee8", border: "#8a8a85" },
};

/** Unchanged values are not written again: this runs every second. */
function set<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): void {
  if (target[key] !== value) target[key] = value;
}

function updateBadge(win: Window, container: HTMLElement): void {
  const find = (name: string) => container.querySelector(`.zotcloud-${name}`) as HTMLElement | null;
  const badge = find("sync-badge");
  const dot = find("status-dot");
  const text = find("status-text");
  const meta = find("sync-meta");
  const stateManager = (Zotero.ZotCloud as any)?.stateManager as StateManager | undefined;
  const engine = (Zotero.ZotCloud as any)?.syncEngine as SyncEngine | undefined;
  if (!badge || !dot || !text || !meta || !stateManager || !engine) return;

  const state = stateManager.getSyncState();
  const transfers = transferMonitor.getState();
  const connected = engine.getConnections().length > 0;
  const providerName = connected && state.provider
    ? state.provider.charAt(0).toUpperCase() + state.provider.slice(1)
    : "";

  let color = COLORS.green;
  let label = tr("zotcloud-status-synced");
  if (state.status === "syncing") {
    color = COLORS.blue;
    label = transfers.label
      ? tr("zotcloud-status-progress", { done: transfers.done, total: transfers.total })
      : tr("zotcloud-status-syncing");
  } else if (!connected) {
    color = COLORS.grey;
    label = tr("zotcloud-status-not-connected");
  } else if (state.status === "conflict") {
    color = COLORS.amber;
    label = tr("zotcloud-status-conflicts", { count: stateManager.conflictCount });
  } else if (state.status === "error") {
    color = COLORS.red;
    label = tr("zotcloud-status-error");
  }

  // Problems stay visible here instead of interrupting with a dialog.
  const problems = transfers.failures.length + transfers.notices.filter(n => !n.info).length;
  const notes = transfers.notices.filter(n => n.info).length;
  const noticeText = transfers.notices.map(notice => localize(notice.text)).join("\n");
  let title: string;
  if (transfers.paused) {
    label = tr("zotcloud-status-paused");
    title = tr("zotcloud-title-paused");
  } else {
    title = noticeText || (connected ? tr("zotcloud-title-sync") : tr("zotcloud-title-not-connected"));
    if (problems > 0) {
      if (state.status === "idle" && connected) {
        color = { ...color, dot: COLORS.amber.dot };
        label = "ZotCloud";
      }
      label += ` (${tr("zotcloud-status-problems", { count: problems })})`;
    } else if (notes > 0) {
      label += ` (${tr("zotcloud-status-notices", { count: notes })})`;
    }
  }

  dot.style.background = color.dot;
  text.style.color = color.text;
  badge.style.background = color.background;
  badge.style.border = `1px solid ${color.border}`;

  // In a narrow window keep only the dot, unless there is something to report.
  const compact = (win.innerWidth || 0) < COMPACT_BELOW_PX;
  const quiet = state.status === "idle" && !transfers.paused && problems === 0 && notes === 0;
  set(text, "hidden", compact && quiet);
  set(meta, "hidden", compact);
  if (compact) {
    title = `${label}\n${title}`;
    if (transfers.paused) label = tr("zotcloud-status-paused-short");
    else if (problems > 0) label = `\u26a0 ${problems}`;
    else if (transfers.label) label = `${transfers.done}/${transfers.total}`;
    else if (notes > 0) label = `\u2139 ${notes}`;
  }
  set(text, "textContent", label);
  set(badge, "title", title);
  badge.setAttribute("aria-label", `${label}. ${title}`);

  // Time since last sync
  let when: string;
  if (!connected) when = "";
  else if (state.lastSuccessfulSync > 0) {
    const ago = formatTimeAgo(state.lastSuccessfulSync);
    when = providerName ? tr("zotcloud-meta-via", { time: ago, provider: providerName }) : ago;
  } else {
    when = providerName
      ? tr("zotcloud-meta-provider", { provider: providerName })
      : tr("zotcloud-meta-never");
  }
  set(meta, "textContent", when);
}

function formatTimeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);

  if (seconds < 60) return tr("zotcloud-time-now");
  if (seconds < 3600) return tr("zotcloud-time-minutes", { count: Math.floor(seconds / 60) });
  if (seconds < 86400) return tr("zotcloud-time-hours", { count: Math.floor(seconds / 3600) });
  return tr("zotcloud-time-days", { count: Math.floor(seconds / 86400) });
}
