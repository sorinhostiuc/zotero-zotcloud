import { SyncEngine } from "../core/sync-engine";
import { transferMonitor } from "../core/transfer-monitor";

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

  const fill = (id: string, lines: string[]) => {
    const list = byId(id);
    list.replaceChildren(...lines.map((line) => {
      const row = doc.createElement("div");
      row.textContent = line;
      return row;
    }));
    byId(`${id}-section`).hidden = lines.length === 0;
  };

  const render = () => {
    const state = transferMonitor.getState();
    const running = state.label !== "";
    byId("summary").textContent = running
      ? `${state.label}: ${state.done}/${state.total}`
      : state.paused ? "Paused: automatic sync is off until you resume" : "No transfer in progress";
    const bar = byId("bar") as HTMLProgressElement;
    bar.max = Math.max(1, state.total);
    bar.value = running ? state.done : 0;
    cancel.disabled = !running || !state.cancellable || state.paused;
    cancel.title = running && !state.cancellable ? "This step has to finish to keep the cloud copy complete" : "";
    sync.textContent = state.paused ? "Resume" : "Sync now";
    sync.disabled = running;
    retry.disabled = running || state.failures.length === 0;
    fill("active", state.active.map(file => `${file.name} (${file.percent}%)`));
    fill("problems", [
      ...state.notices.map(notice => notice.count > 1 ? `${notice.text} (${notice.count}x)` : notice.text),
      ...state.failures.map(failure => failure.text),
    ]);
    fill("journal", state.journal.slice(-200).reverse().map(entry =>
      `${new Date(entry.time).toLocaleTimeString()}  ${entry.text}`));
  };

  const unsubscribe = transferMonitor.subscribe(render);
  win.addEventListener("unload", unsubscribe);
  render();
}
