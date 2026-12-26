import { SyncEngine } from "../core/sync-engine";
import { transferMonitor } from "../core/transfer-monitor";
import { localize } from "../utils/localize";
import { tr } from "../utils/l10n";

/**
 * Transfer progress window. It exists only while the user wants to see it:
 * openProgressWindow() is called from the menu and the toolbar button, never
 * from sync code. Updates change text in place and never focus the window.
 */

let progressWindow: any = null;

export function openProgressWindow(): void {
  if (progressWindow && !progressWindow.closed) {
    progressWindow.focus(); // the user just asked for it
    return;
  }
  progressWindow = Zotero.getMainWindow().openDialog(
    "chrome://zotcloud/content/progress.xhtml",
    "zotcloud-progress",
    "chrome,dialog=no,centerscreen,resizable,width=560,height=480",
    { Zotero },
  );
}

export function closeProgressWindow(): void {
  if (progressWindow && !progressWindow.closed) progressWindow.close();
  progressWindow = null;
}

/** Called by progress.xhtml once it has loaded. */
export function initProgressWindow(win: Window): void {
  const doc = win.document;
  const byId = (id: string) => doc.getElementById(id)!;
  const engine = () => (Zotero.ZotCloud as any).syncEngine as SyncEngine;

  const cancel = byId("cancel") as HTMLButtonElement;
  const sync = byId("sync") as HTMLButtonElement;
  const retry = byId("retry") as HTMLButtonElement;
  cancel.addEventListener("click", () => transferMonitor.cancel());
  sync.addEventListener("click", () => { engine().syncNow({ manual: true }); });
  retry.addEventListener("click", () => { engine().syncNow({ manual: true, retryFailed: true }); });

  doc.title = tr("zotcloud-progress-title");
  cancel.textContent = tr("zotcloud-progress-cancel");
  retry.textContent = tr("zotcloud-progress-retry");
  byId("bar").setAttribute("aria-labelledby", "summary");
  for (const id of ["active", "notices", "problems", "journal"]) {
    byId(`${id}-section`).querySelector("h2")!.textContent = tr(`zotcloud-progress-${id}`);
  }

  const fill = (id: string, lines: string[]) => {
    const list = byId(id);
    list.replaceChildren(...lines.map((line) => {
      const row = doc.createElement("div");
      row.textContent = line;
      return row;
    }));
    byId(`${id}-section`).hidden = lines.length === 0;
  };
  // Rows are kept from one update to the next, so that a click on a button is
  // not lost when a percentage changes. cancelFile() comes with lot FILES.
  const rows = new Map<unknown, { row: HTMLElement; text: Text }>();
  const showActive = (files: Array<{ id?: number; name: string; percent: number; cancellable?: boolean }>) => {
    const current = new Set<unknown>();
    for (const file of files) {
      const key = file.id ?? file.name;
      current.add(key);
      let entry = rows.get(key);
      if (!entry) {
        const row = doc.createElement("div");
        const text = doc.createTextNode("");
        row.appendChild(text);
        const monitor = transferMonitor as unknown as { cancelFile?(id: number): boolean };
        if (file.cancellable && monitor.cancelFile) {
          const stop = doc.createElement("button");
          stop.textContent = tr("zotcloud-transfer-cancel-file");
          stop.style.marginInlineStart = "8px";
          stop.addEventListener("click", () => { stop.disabled = true; monitor.cancelFile!(file.id!); });
          row.appendChild(stop);
        }
        byId("active").appendChild(row);
        rows.set(key, entry = { row, text });
      }
      entry.text.textContent = `${file.name} (${file.percent}%)`;
    }
    for (const [key, { row }] of rows) {
      if (!current.has(key)) { row.remove(); rows.delete(key); }
    }
    byId("active-section").hidden = files.length === 0;
  };
  const counted = (notice: { text: string; count: number }) =>
    notice.count > 1 ? `${localize(notice.text)} (${notice.count}x)` : localize(notice.text);
  const RUNS: Record<string, string> = {
    "Uploading attachments": "zotcloud-run-upload",
    "Downloading attachments": "zotcloud-run-download",
    "Reorganizing attachments": "zotcloud-run-reorganize",
  };

  const render = () => {
    const state = transferMonitor.getState();
    const running = state.label !== "";
    // Between two phases there is no run, but the sync is not over.
    const busy = running || !!engine()?.isSyncing;
    const label = RUNS[state.label] ? tr(RUNS[state.label]) : state.label;
    byId("summary").textContent = running
      ? `${label}: ${state.done}/${state.total}`
      : state.paused ? tr("zotcloud-progress-paused")
      : busy ? tr("zotcloud-status-syncing") : tr("zotcloud-progress-idle");
    const bar = byId("bar") as HTMLProgressElement;
    bar.max = Math.max(1, state.total);
    bar.value = running ? state.done : 0;
    cancel.disabled = !running || !state.cancellable || state.paused;
    cancel.title = running && !state.cancellable ? tr("zotcloud-progress-cannot-cancel") : "";
    sync.textContent = state.paused ? tr("zotcloud-progress-resume") : tr("zotcloud-progress-sync");
    sync.disabled = busy;
    retry.disabled = busy || state.failures.length === 0;
    showActive(state.active);
    fill("notices", state.notices.filter(n => n.info).map(counted));
    fill("problems", [
      ...state.notices.filter(n => !n.info).map(counted),
      ...state.failures.map(failure => localize(failure.text)),
    ]);
    fill("journal", state.journal.slice(-200).reverse().map(entry =>
      `${new Date(entry.time).toLocaleTimeString()}  ${localize(entry.text)}`));
  };

  const unsubscribe = transferMonitor.subscribe(render);
  // The end of a phase without files sends no event.
  const timer = setInterval(render, 1000);
  win.addEventListener("unload", () => { unsubscribe(); clearInterval(timer); });
  render();
}
