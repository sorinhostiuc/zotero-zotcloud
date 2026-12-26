/**
 * Buttons for the file operations of the engine (lot FILES): approving the
 * removal of cloud-only files with a Push, missing files, and interrupted
 * operations. Each appears only if the engine offers the call behind it.
 * There is deliberately no cloud cleanup button, and nothing here calls
 * resumeOperation(): it removes the files listed when the operation started,
 * which another device may be using by now. An interrupted Push or Delete is
 * done again instead, from a fresh plan with its own list and confirmation.
 */
import { logError } from "../utils/logger";
import { localize } from "../utils/localize";
import { tr } from "../utils/l10n";
import { ConfirmPlan, confirmPlan } from "./confirm-plan";

/** The parts of the engine used here, as lot FILES declares them. */
interface CloudFile { name: string }
interface PushPlan {
  replaces: { itemsOnlyInCloud: string[] };
  attachmentsOnlyInCloud: CloudFile[];
  blockers: string[];
}
interface MissingFile {
  id: string;
  title: string;
  fileName: string;
  reason: string;
  error?: string;
  inCloud: boolean;
}
interface Operation {
  kind: "push" | "cleanup" | "delete";
  connection: string;
  startedAt: number;
  phase: "uploading" | "removing";
  /** `created`: what an unfinished push has added, and abandoning it removes. */
  data: { created: string[] };
}
interface RemovalPlan {
  connections: Array<{ remove: string[]; foreign: string[] }>;
  blockers: string[];
}
interface AbandonPlan {
  remove: string[];
  kept: Array<{ path: string; reason: string }>;
}
interface FileEngine {
  planPush?(): Promise<PushPlan>;
  pushToCloud(options?: { plan: PushPlan; deleteAttachments?: boolean }): Promise<string>;
  listMissingFiles?(): Promise<MissingFile[]>;
  recoverMissingFiles?(ids: string[]): Promise<{ done: number; total: number }>;
  listInterruptedOperations?(): Promise<Operation[]>;
  planDeleteCloudData?(): Promise<RemovalPlan>;
  deleteAllCloudData(plan?: RemovalPlan): Promise<string | void>;
  planAbandonOperation?(op: Operation): Promise<AbandonPlan>;
  abandonOperation?(op: Operation, plan: AbandonPlan): Promise<{ removed: string[]; kept: string[] }>;
}

const message = (err: unknown) => localize((err as { message?: string })?.message || String(err));

/**
 * Ask before a Push. Returns the push to run, or null if the user gave up.
 * `general` is the confirmation without its lists.
 */
export async function preparePush(
  doc: Document, engine: unknown, general: ConfirmPlan,
): Promise<(() => Promise<string>) | null> {
  const files = engine as FileEngine;
  if (!files.planPush) {
    return await confirmPlan(doc, general) ? () => files.pushToCloud() : null;
  }
  const plan = await files.planPush();
  if (plan.blockers.length) throw new Error(plan.blockers.join("\n"));
  const cloudOnly = plan.attachmentsOnlyInCloud.map(file => file.name);
  const confirm: ConfirmPlan = {
    ...general,
    groups: [
      { title: tr("zotcloud-plan-items-replaced"), names: plan.replaces.itemsOnlyInCloud },
      { title: tr("zotcloud-plan-cloud-only"), names: cloudOnly },
    ].filter(group => group.names.length > 0),
    option: cloudOnly.length ? { label: tr("zotcloud-plan-remove-files") } : undefined,
  };
  if (!await confirmPlan(doc, confirm)) return null;
  const deleteAttachments = !!confirm.option?.checked;
  return () => files.pushToCloud(deleteAttachments ? { plan, deleteAttachments } : { plan });
}

/** The same for Delete cloud data. */
export async function prepareDelete(
  doc: Document, engine: unknown, general: ConfirmPlan,
): Promise<(() => Promise<string | void>) | null> {
  const files = engine as FileEngine;
  if (!files.planDeleteCloudData) {
    return await confirmPlan(doc, general) ? () => files.deleteAllCloudData() : null;
  }
  const plan = await files.planDeleteCloudData();
  if (plan.blockers.length) throw new Error(plan.blockers.join("\n"));
  const confirmed = await confirmPlan(doc, {
    ...general,
    groups: [
      { title: tr("zotcloud-plan-removed"), names: plan.connections.flatMap(c => c.remove) },
      { title: tr("zotcloud-plan-foreign"), names: plan.connections.flatMap(c => c.foreign) },
    ].filter(group => group.names.length > 0),
  });
  return confirmed ? () => files.deleteAllCloudData(plan) : null;
}

/** The "Files and interrupted operations" part of the settings. */
export function appendFileActions(
  parent: HTMLElement,
  doc: Document,
  engine: unknown,
  button: (label: string) => HTMLButtonElement,
  /** What the Push and Delete buttons do, including their confirmation and result. */
  again: Record<"push" | "delete", () => Promise<void>>,
): void {
  const files = engine as FileEngine;
  if (!files.listMissingFiles && !files.listInterruptedOperations) return;

  const make = (tag: string, style: string, text = "") => {
    const element = doc.createElement(tag);
    element.style.cssText = style;
    element.textContent = text;
    return element;
  };
  const section = make("div", "margin:12px 0 16px;");
  section.id = "zotcloud-files";
  section.appendChild(make("h2", "color:#1a1a1a;margin-bottom:8px;", tr("zotcloud-files-title")));
  const operations = make("div", "");
  const missing = make("div", "font-size:11px;max-height:180px;overflow:auto;overflow-wrap:anywhere;");
  const status = make("div", "font-size:11px;color:#6b6b6b;margin-top:6px;white-space:pre-wrap;");
  status.id = "zotcloud-files-status";
  status.setAttribute("role", "status");

  /** Run one action with its button disabled, and say how it ended. */
  const run = async (control: HTMLButtonElement, action: () => Promise<string | void>) => {
    control.disabled = true;
    status.style.color = "#6b6b6b";
    status.textContent = "";
    try {
      status.textContent = await action() || "";
    } catch (err) {
      status.style.color = "#a32d2d";
      status.textContent = message(err);
      logError("File action failed", err);
    } finally {
      control.disabled = false;
    }
  };

  const showOperations = async () => {
    const open = await files.listInterruptedOperations?.() ?? [];
    operations.replaceChildren(...open.map((op) => {
      const row = make("div", "display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px;font-size:11px;");
      row.appendChild(make("span", "", tr(`zotcloud-operation-${op.kind}`, {
        time: new Date(op.startedAt).toLocaleString(), connection: op.connection,
      })));
      if (op.kind !== "cleanup") {
        const kind = op.kind;
        const redo = button(tr(`zotcloud-operation-again-${kind}`));
        redo.dataset.action = "again";
        redo.addEventListener("click", () => run(redo, async () => {
          try { await again[kind](); }
          finally { await showOperations(); }
        }));
        row.appendChild(redo);
      }
      const abandon = button(tr("zotcloud-operation-abandon"));
      abandon.dataset.action = "abandon";
      abandon.addEventListener("click", () => run(abandon, async () => {
        // What goes is decided by the engine, from what is in the cloud now.
        const plan = await files.planAbandonOperation!(op);
        const planned = [...plan.remove];
        if (planned.length && !await confirmPlan(doc, {
          title: tr("zotcloud-confirm-abandon-title"),
          action: tr("zotcloud-operation-abandon"),
          targets: [],
          summary: tr("zotcloud-confirm-abandon-summary"),
          groups: [{ title: tr("zotcloud-plan-removed"), names: planned }],
          irreversible: tr("zotcloud-confirm-abandon-irreversible"),
        })) return;
        const report = (removed: string[], kept: string[]) => [
          removed.length ? tr("zotcloud-abandon-removed", { count: removed.length, names: removed.join(", ") })
            : tr("zotcloud-abandon-removed-none"),
          kept.length ? tr("zotcloud-abandon-kept", { count: kept.length, names: kept.join(", ") }) : "",
        ].filter(Boolean).join("\n");
        const keptBefore = plan.kept.map(file => file.path);
        try {
          const result = await files.abandonOperation!(op, plan);
          return [tr("zotcloud-operation-abandoned"), report(result.removed, [...keptBefore, ...result.kept])].join("\n");
        } catch (err) {
          // The engine takes a file off the operation's list once it is gone, and keeps the operation.
          const left = planned.filter(path => op.data.created.includes(path));
          throw new Error([
            report(planned.filter(path => !left.includes(path)), keptBefore),
            tr("zotcloud-abandon-failed", { names: left.join(", "), error: message(err) }),
          ].join("\n"));
        } finally {
          await showOperations();
        }
      }));
      row.appendChild(abandon);
      return row;
    }));
  };

  section.appendChild(operations);

  if (files.listMissingFiles) {
    const show = button(tr("zotcloud-missing-show"));
    show.id = "zotcloud-missing-show";
    const recover = button(tr("zotcloud-missing-recover"));
    recover.id = "zotcloud-missing-recover";
    recover.style.marginLeft = "8px";
    recover.hidden = true;

    const list = async () => {
      const found = await files.listMissingFiles!();
      missing.replaceChildren(...found.map((file) => {
        const row = make("label", "display:flex;gap:6px;align-items:flex-start;padding:2px 0;");
        const box = make("input", "margin:1px 0 0;") as HTMLInputElement;
        box.type = "checkbox";
        box.value = file.id;
        box.disabled = !file.inCloud;
        row.appendChild(box);
        const reason = [
          tr(`zotcloud-missing-reason-${file.reason}`),
          localize(file.error || ""),
          file.inCloud ? "" : tr("zotcloud-missing-not-in-cloud"),
        ].filter(Boolean).join("; ");
        row.appendChild(make("span", "", `${file.title} (${file.fileName}): ${reason}`));
        return row;
      }));
      recover.hidden = !found.some(file => file.inCloud);
      return found.length;
    };

    show.addEventListener("click", () => run(show, async () =>
      await list() ? "" : tr("zotcloud-missing-none")));
    recover.addEventListener("click", () => run(recover, async () => {
      const ids = Array.from(missing.querySelectorAll("input"))
        .filter(box => box.checked).map(box => box.value);
      if (!ids.length) return;
      status.textContent = tr("zotcloud-missing-recovering");
      try {
        const result = await files.recoverMissingFiles!(ids);
        return tr("zotcloud-missing-recovered", { done: result.done, total: result.total });
      } finally {
        await list();
      }
    }));
    section.appendChild(show);
    section.appendChild(recover);
    section.appendChild(missing);
  }

  section.appendChild(status);
  parent.appendChild(section);
  showOperations().catch(err => logError("Could not read interrupted operations", err));
}
