/**
 * Encryption in the settings: the fields of the connection forms, and what a
 * connection shows about itself. Runs only on clicks in a settings window.
 */
import { STILL_LOCKED, unlockStore } from "../core/credentials";
import { EncryptionError, PassphraseError } from "../crypto/errors";
import {
  awaitsDecision, continueUnencrypted, createEncryptedFolder, enterPassphrase, folderRecord, inspectFolder,
  joinEncryptedFolder, rememberFolder, unlockFolder, usePlainFolder,
} from "../crypto/folder";
import { say } from "../crypto/messages";
import { transferMonitor } from "../core/transfer-monitor";
import type { SyncEngine } from "../core/sync-engine";
import type { CloudGate } from "../providers/cloud-gate";
import type { CloudProvider } from "../providers/provider";
import { normalizeCloudFolder } from "../utils/remote-path";
import { errorMessage } from "../utils/transfer";

const SMALL = "font-size:11px;line-height:1.4;margin-bottom:8px;";
const RED = "#a32d2d";

function add<K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement, tag: K, style = "", text = "",
): HTMLElementTagNameMap[K] {
  const element = parent.ownerDocument.createElement(tag);
  element.style.cssText = style;
  if (text) element.textContent = text;
  parent.appendChild(element);
  return element;
}

function field(parent: HTMLElement, id: string, label: string, secret: boolean): HTMLInputElement {
  const caption = add(parent, "label", "display:block;font-size:11px;margin-bottom:2px;", say(label));
  const input = add(parent, "input", "width:100%;font-size:12px;height:32px;padding:5px 10px;box-sizing:border-box;margin-bottom:8px;");
  input.id = id;
  input.type = secret ? "password" : "text";
  if (secret) input.autocomplete = "off";
  caption.htmlFor = id;
  return input;
}

function button(parent: HTMLElement, label: string, click: () => Promise<void> | void): HTMLButtonElement {
  const element = add(parent, "button", "font-size:11px;padding:5px 12px;margin:0 8px 8px 0;cursor:pointer;", say(label));
  element.type = "button";
  element.addEventListener("click", async () => {
    element.disabled = true;
    try { await click(); } finally { element.disabled = false; }
  });
  return element;
}

export interface EncryptionForm {
  element: HTMLElement;
  /**
   * After signing in and before the connection is added: create, join or refuse
   * the folder. If the connection fails afterwards, undo() puts back what was
   * decided for the former one.
   */
  prepare(provider: CloudProvider, key: string, cloudFolder: string): Promise<PreparedFolder>;
}

export interface PreparedFolder {
  folder: string;
  encrypted: boolean;
  /** To be shown, if any. */
  warning: string;
  undo(): Promise<void>;
}

/** `ownFolder`: for forms without a folder field of their own (OAuth). */
export function encryptionForm(doc: Document, options: { ownFolder?: string; ticked?: boolean } = {}): EncryptionForm {
  const element = doc.createElement("div");
  element.id = "zotcloud-encryption-form";
  const label = add(element, "label", "display:block;font-size:12px;margin-bottom:8px;");
  const box = add(label, "input");
  box.type = "checkbox";
  box.id = "zotcloud-encrypt-folder";
  label.appendChild(doc.createTextNode(` ${say("zotcloud-enc-option")}`));

  const details = add(element, "div");
  add(details, "div", SMALL, say("zotcloud-enc-what"));
  const folderInput = options.ownFolder === undefined ? null
    : field(details, "zotcloud-encryption-folder", "zotcloud-enc-folder", false);
  if (folderInput) folderInput.value = `${options.ownFolder}-encrypted`;
  const passphrase = field(details, "zotcloud-passphrase", "zotcloud-enc-passphrase", true);
  const again = field(details, "zotcloud-passphrase-again", "zotcloud-enc-passphrase-again", true);
  add(details, "div", `${SMALL}color:${RED};`, say("zotcloud-enc-warning"));

  const show = () => { details.style.display = box.checked ? "" : "none"; };
  box.addEventListener("change", show);
  box.checked = !!options.ticked;
  show();

  return {
    element,
    async prepare(provider, key, cloudFolder) {
      const folder = normalizeCloudFolder(box.checked && folderInput ? folderInput.value : cloudFolder);
      if (!box.checked) {
        if (await inspectFolder(provider, folder) === "encrypted") {
          box.checked = true;
          if (folderInput) folderInput.value = folder;
          show();
          throw new PassphraseError(say("zotcloud-enc-needs-passphrase"));
        }
        const undo = await rememberFolder(key);
        await usePlainFolder(provider, key, folder);
        return { folder, encrypted: false, warning: "", undo };
      }
      if (await unlockStore() === "cancelled") throw new PassphraseError(STILL_LOCKED);
      const kind = await inspectFolder(provider, folder);
      if (kind === "data") throw new EncryptionError(say("zotcloud-enc-folder-not-empty"));
      const undo = await rememberFolder(key);
      const saved = kind === "encrypted"
        ? await joinEncryptedFolder(provider, key, folder, passphrase.value)
        : await createEncryptedFolder(provider, key, folder, passphrase.value, again.value);
      passphrase.value = again.value = "";
      return { folder, encrypted: true, warning: saved ? "" : say("zotcloud-enc-session-only"), undo };
    },
  };
}

export interface ConnectionActions {
  /** Something was decided: show the settings again and sync. */
  changed(): void;
  /** Open the connection form of this connection, with encryption ticked. */
  newFolder(): void;
}

/** Damaged lists and change files of a connection, and the ways out; nothing if there are none. */
export function damageStatus(
  doc: Document, conn: { key: string; provider: CloudGate }, engine: SyncEngine, changed: () => void,
): HTMLElement {
  const element = doc.createElement("div");
  element.className = "zotcloud-damage-status";
  const part = (text: string, label: string, act: () => Promise<void>) => {
    const problem = add(element, "div", `${SMALL}color:${RED};`, text);
    problem.setAttribute("role", "alert");
    button(element, label, async () => {
      try {
        await act();
        changed();
      } catch (err) {
        problem.textContent = errorMessage(err);
      }
    });
  };

  const lists = conn.provider.damagedLists;
  if (lists.length) {
    part(say("zotcloud-enc-rebuild-what", { path: lists.join(", ") }), "zotcloud-enc-rebuild", async () => {
      const { copies, unlisted } = await engine.rebuildLists(conn.key);
      if (!copies.length) return; // readable again
      const text = say("zotcloud-enc-rebuilt", { connection: conn.key, files: copies.join(", ") });
      transferMonitor.notice(`rebuilt:${conn.key}`,
        unlisted ? `${text} ${say("zotcloud-enc-rebuilt-unlisted", { count: unlisted })}` : text, true);
    });
  }
  const files = engine.damagedFiles(conn.key);
  if (files.length) {
    const names = files.map(({ name, device }) => device ? `${name} (${device})` : name).join(", ");
    part(say("zotcloud-enc-damaged-files", { files: names }), "zotcloud-enc-go-on", () => engine.goOnWithout(conn.key, files));
  }
  return element;
}

/** What the card of a connection says about encryption, and what the user can do about it. */
export function encryptionStatus(
  doc: Document, conn: { key: string; provider: CloudGate; cloudFolder: string }, actions: ConnectionActions,
): HTMLElement {
  const element = doc.createElement("div");
  element.className = "zotcloud-encryption-status";
  const state = add(element, "div", "font-size:11px;");
  const problem = add(element, "div", `${SMALL}color:${RED};`);
  problem.setAttribute("role", "alert");

  if (awaitsDecision(conn.key, conn.cloudFolder)) {
    state.textContent = say("zotcloud-enc-state-plain");
    problem.textContent = say("zotcloud-enc-decide");
    button(element, "zotcloud-enc-choice-continue", () => {
      continueUnencrypted(conn.key, conn.cloudFolder);
      actions.changed();
    });
    button(element, "zotcloud-enc-choice-new-folder", () => actions.newFolder());
    return element;
  }

  state.textContent = say(conn.provider.encrypted ? "zotcloud-enc-state-encrypted" : "zotcloud-enc-state-plain");
  const record = folderRecord(conn.key);
  if (record?.state === "closed") problem.textContent = say("zotcloud-enc-closed");
  if (!conn.provider.encrypted || record?.state !== "encrypted") return element;

  const shown = conn.provider.olderVersions;
  if (shown.length) {
    problem.textContent = say("zotcloud-enc-rollback", { path: shown.map(v => v.path).join(", ") });
    button(element, "zotcloud-enc-accept", async () => {
      await conn.provider.acceptCurrentVersions(shown);
      actions.changed();
    });
  }
  unlockFolder(conn.key, record.header).catch((err) => {
    problem.textContent = errorMessage(err);
    const input = field(element, `zotcloud-passphrase-${conn.key}`, "zotcloud-enc-passphrase", true);
    button(element, "zotcloud-enc-save", async () => {
      try {
        if (await unlockStore() === "cancelled") throw new PassphraseError(STILL_LOCKED);
        const saved = await enterPassphrase(conn.key, input.value);
        input.value = "";
        if (saved) actions.changed();
        else problem.textContent = say("zotcloud-enc-session-only");
      } catch (error) {
        problem.textContent = errorMessage(error);
      }
    });
  });
  return element;
}
