import { StateManager } from "../core/state-manager";
import { SyncEngine } from "../core/sync-engine";
import { transferMonitor } from "../core/transfer-monitor";
import { openProgressWindow } from "./progress-window";

/**
 * Toolbar sync status badge.
 * Shows sync state (green/blue/amber/red) in Zotero's toolbar,
 * following ZotCloud_Mockup_MainWindow.html design.
 */

let updateInterval: ReturnType<typeof setInterval> | null = null;
let unsubscribe: (() => void) | null = null;
const COMPACT_BELOW_PX = 1300;

export function initToolbar(doc: Document): void {
  const stateManager = (Zotero.ZotCloud as any).stateManager as StateManager;
  const syncEngine = (Zotero.ZotCloud as any).syncEngine as SyncEngine;

  const toolbar = doc.getElementById("zotero-items-toolbar") ||
    doc.getElementById("zotero-toolbar");
  if (!toolbar) return;

  // Create sync badge container
  const badge = doc.createElement("div");
  badge.id = "zotcloud-sync-badge";
  badge.style.cssText =
    "display:flex;align-items:center;gap:6px;padding:4px 10px;" +
    "border-radius:6px;cursor:pointer;margin-left:8px;font-size:12px;font-weight:500;" +
    "white-space:nowrap;";

  // Status indicator dot
  const dot = doc.createElement("span");
  dot.id = "zotcloud-status-dot";
  dot.style.cssText = "width:8px;height:8px;border-radius:50%;flex-shrink:0;";

  // Status text
  const text = doc.createElement("span");
  text.id = "zotcloud-status-text";
  text.style.cssText = "font-size:12px;";

  // Sync time
  const meta = doc.createElement("span");
  meta.id = "zotcloud-sync-meta";
  meta.style.cssText = "font-size:11px;color:#999;margin-left:4px;";

  badge.appendChild(dot);
  badge.appendChild(text);
  badge.appendChild(meta);

  // Click to sync
  badge.addEventListener("click", () => {
    syncEngine.syncNow({ manual: true });
  });

  // Details on demand: progress, journal, errors, cancel
  const details = doc.createElement("button");
  details.id = "zotcloud-details";
  details.textContent = "\u22ef";
  details.title = "ZotCloud: transfer progress, journal and errors";
  details.style.cssText =
    "flex-shrink:0;margin-left:4px;padding:2px 8px;border:1px solid #c0c0b8;border-radius:6px;" +
    "background:transparent;color:inherit;cursor:pointer;";
  details.addEventListener("click", () => openProgressWindow());

  // Create container and append to toolbar
  const container = doc.createElement("div");
  container.id = "zotcloud-toolbar-container";
  container.style.cssText = "display:flex;align-items:center;flex-shrink:0;";
  container.appendChild(badge);
  container.appendChild(details);
  // Before the search field: at the end it is cut off when the window is narrow.
  const search = doc.getElementById("zotero-tb-search-spinner");
  if (search?.parentNode === toolbar) toolbar.insertBefore(container, search);
  else toolbar.appendChild(container);

  // Start periodic status updates
  updateToolbarStatus(doc, stateManager);
  updateInterval = setInterval(
    () => updateToolbarStatus(doc, stateManager),
    5000,
  );
  unsubscribe = transferMonitor.subscribe(() => updateToolbarStatus(doc, stateManager));
}

export function destroyToolbar(): void {
  unsubscribe?.();
  unsubscribe = null;
  if (updateInterval) {
    clearInterval(updateInterval);
    updateInterval = null;
  }
}

function updateToolbarStatus(doc: Document, stateManager: StateManager): void {
  const dot = doc.getElementById("zotcloud-status-dot");
  const text = doc.getElementById("zotcloud-status-text");
  const meta = doc.getElementById("zotcloud-sync-meta");
  const badge = doc.getElementById("zotcloud-sync-badge");

  if (!dot || !text || !meta || !badge) return;

  const state = stateManager.getSyncState();
  const transfers = transferMonitor.getState();
  const providerName = state.provider
    ? state.provider.charAt(0).toUpperCase() + state.provider.slice(1)
    : "";

  switch (state.status) {
    case "idle":
      dot.style.background = "#1d9e75";
      text.textContent = "ZotCloud synced";
      text.style.color = "#0f6e56";
      badge.style.background = "#e1f5ee";
      badge.style.border = "1px solid #0f6e56";
      break;
    case "syncing":
      dot.style.background = "#378add";
      text.textContent = transfers.label
        ? `Syncing ${transfers.done}/${transfers.total}`
        : "Syncing...";
      text.style.color = "#185fa5";
      badge.style.background = "#e6f1fb";
      badge.style.border = "1px solid #378add";
      break;
    case "conflict":
      dot.style.background = "#ba7517";
      text.textContent = `${stateManager.pendingChanges} conflicts`;
      text.style.color = "#854f0b";
      badge.style.background = "#faeeda";
      badge.style.border = "1px solid #ba7517";
      break;
    case "error":
      dot.style.background = "#a32d2d";
      text.textContent = "Sync error";
      text.style.color = "#a32d2d";
      badge.style.background = "#fcebeb";
      badge.style.border = "1px solid #a32d2d";
      break;
  }

  // Problems stay visible here instead of interrupting with a dialog.
  const problems = transfers.failures.length + transfers.notices.length;
  if (transfers.paused) {
    text.textContent = "ZotCloud paused";
    badge.title = "Automatic sync is paused. Click to resume and sync now.";
  } else {
    badge.title = transfers.notices.map(notice => notice.text).join("\n") || "Click to sync now";
    if (problems > 0) {
      if (state.status === "idle") {
        dot.style.background = "#ba7517";
        text.textContent = "ZotCloud";
      }
      text.textContent += ` (${problems} problem${problems > 1 ? "s" : ""})`;
    }
  }

  // In a narrow window keep only the dot, unless there is something to report.
  const compact = (doc.defaultView?.innerWidth || 0) < COMPACT_BELOW_PX;
  const quiet = state.status === "idle" && !transfers.paused && problems === 0;
  text.hidden = compact && quiet;
  meta.hidden = compact;
  if (compact) {
    badge.title = `${text.textContent}\n${badge.title}`;
    if (transfers.paused) text.textContent = "Paused";
    else if (problems > 0) text.textContent = `\u26a0 ${problems}`;
    else if (transfers.label) text.textContent = `${transfers.done}/${transfers.total}`;
  }

  // Time since last sync
  if (state.lastSuccessfulSync > 0) {
    const ago = formatTimeAgo(state.lastSuccessfulSync);
    meta.textContent = `${ago}${providerName ? " via " + providerName : ""}`;
  } else {
    meta.textContent = providerName ? `via ${providerName}` : "Not synced yet";
  }
}

function formatTimeAgo(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);

  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
