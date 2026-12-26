import { tr } from "../utils/l10n";

/**
 * The confirmation shown before an action that can lose data. It is a modal
 * <dialog> inside the window the user clicked in, so no new window appears.
 * Cancel is focused and is what Enter and Escape do.
 */
export interface ConfirmPlan {
  title: string;
  /** Label of the button that goes ahead. */
  action: string;
  targets: Array<{ provider: string; folder: string }>;
  summary: string;
  /** Exactly what is affected. Every name is listed. */
  groups: Array<{ title: string; names: string[] }>;
  /** What cannot be undone. */
  irreversible: string;
  /** An extra the user may approve, unchecked at first. `checked` holds the answer. */
  option?: { label: string; checked?: boolean };
}

const HTML = "http://www.w3.org/1999/xhtml";

/** Call only from a click handler. Resolves true only if the user chose the action. */
export function confirmPlan(doc: Document, plan: ConfirmPlan): Promise<boolean> {
  doc.getElementById("zotcloud-confirm")?.remove();
  const make = (tag: string, style: string, text?: string) => {
    const element = doc.createElementNS(HTML, tag) as HTMLElement;
    element.style.cssText = style;
    if (text !== undefined) element.textContent = text;
    return element;
  };

  const dialog = make("dialog",
    "width:min(460px,90%);max-height:90%;padding:16px 18px;border:1px solid #8a8a85;border-radius:8px;" +
    "background:#ffffff;color:#1a1a1a;font:12px/1.5 system-ui,sans-serif;overflow-y:auto;") as HTMLDialogElement;
  dialog.id = "zotcloud-confirm";
  dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-labelledby", "zotcloud-confirm-title");
  dialog.setAttribute("aria-describedby", "zotcloud-confirm-summary");

  const title = make("div", "font-size:14px;font-weight:600;margin-bottom:8px;", plan.title);
  title.id = "zotcloud-confirm-title";
  dialog.appendChild(title);
  for (const target of plan.targets) {
    dialog.appendChild(make("div", "font-weight:500;overflow-wrap:anywhere;",
      tr("zotcloud-confirm-target", { provider: target.provider, folder: target.folder })));
  }
  const summary = make("div", "margin-top:8px;", plan.summary);
  summary.id = "zotcloud-confirm-summary";
  dialog.appendChild(summary);

  for (const group of plan.groups) {
    dialog.appendChild(make("div", "margin-top:8px;font-weight:500;",
      `${group.title} (${group.names.length})`));
    const list = make("div",
      "max-height:140px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;padding:6px 8px;" +
      "border:1px solid #e0e0d8;border-radius:4px;", group.names.join("\n"));
    list.setAttribute("tabindex", "0");
    dialog.appendChild(list);
  }
  const option = plan.option;
  let box: HTMLInputElement | null = null;
  if (option) {
    option.checked = false;
    const label = make("label", "display:flex;gap:6px;align-items:flex-start;margin-top:8px;");
    box = make("input", "margin:2px 0 0;") as HTMLInputElement;
    box.id = "zotcloud-confirm-option";
    box.setAttribute("type", "checkbox");
    label.appendChild(box);
    label.appendChild(make("span", "", option.label));
    dialog.appendChild(label);
  }
  dialog.appendChild(make("div", "margin-top:8px;color:#a32d2d;font-weight:500;", plan.irreversible));

  const buttons = make("div", "display:flex;gap:8px;justify-content:flex-end;margin-top:14px;");
  const buttonStyle = "font-size:12px;padding:5px 14px;border-radius:4px;cursor:pointer;background:#ffffff;";
  const cancel = make("button", buttonStyle + "border:1px solid #6b6b6b;color:#1a1a1a;outline:2px solid #378add;outline-offset:1px;",
    tr("zotcloud-confirm-cancel"));
  cancel.id = "zotcloud-confirm-cancel";
  cancel.setAttribute("autofocus", "autofocus");
  const accept = make("button", buttonStyle + "border:1px solid #a32d2d;color:#a32d2d;", plan.action);
  accept.id = "zotcloud-confirm-accept";
  buttons.appendChild(cancel);
  buttons.appendChild(accept);
  dialog.appendChild(buttons);
  (doc.body || doc.documentElement).appendChild(dialog);

  return new Promise((resolve) => {
    let done = false;
    const finish = (answer: boolean) => {
      if (done) return;
      done = true;
      if (option) option.checked = answer && !!box?.checked;
      dialog.remove();
      resolve(answer);
    };
    cancel.addEventListener("click", () => finish(false));
    accept.addEventListener("click", () => finish(true));
    dialog.addEventListener("cancel", () => finish(false)); // Escape
    dialog.addEventListener("close", () => finish(false));
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "open");
  });
}
