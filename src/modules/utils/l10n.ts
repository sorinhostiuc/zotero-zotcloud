/**
 * UI strings, from addon/locale/<locale>/zotcloud.ftl. Zotero picks the locale
 * and falls back to en-US.
 */
import { localize } from "./localize";

let bundle: any = null;

export function tr(id: string, args?: Record<string, string | number>): string {
  try {
    if (!bundle) {
      const Ctor = typeof Localization !== "undefined" ? Localization : Zotero.getMainWindow().Localization;
      bundle = new Ctor(["zotcloud.ftl"], true);
    }
    const value = bundle.formatValueSync(id, args);
    // Fluent wraps placeables in invisible direction marks.
    return value ? value.replace(/[\u2068\u2069]/g, "") : id;
  } catch {
    return id;
  }
}

/**
 * Labels of the provider connection forms, translated after they are built so
 * that the code creating them does not have to change.
 */
const FORM_STRINGS: Record<string, string> = {
  "Server URL": "zotcloud-form-server-url",
  "Username": "zotcloud-form-username",
  "Password": "zotcloud-form-password",
  "Cloud folder path": "zotcloud-settings-cloud-folder",
  "Import from Zotero": "zotcloud-form-import",
  "Connect": "zotcloud-provider-connect",
  "Test Connection": "zotcloud-form-test",
  "Testing...": "zotcloud-form-testing",
  "Connecting...": "zotcloud-form-connecting",
  "Connection successful!": "zotcloud-form-success",
  "Please enter a WebDAV URL.": "zotcloud-form-need-url",
  "Running initial sync...": "zotcloud-form-initial-sync",
  "Uses your regular account credentials — no API keys needed.": "zotcloud-form-preset-hint",
  "Imported credentials from Zotero sync settings.": "zotcloud-form-imported",
  "No WebDAV sync configured in Zotero, or password not found.": "zotcloud-form-not-imported",
  "Client ID / App Key": "zotcloud-form-client-id",
  "Client Secret": "zotcloud-form-client-secret",
  "Client ID is required.": "zotcloud-form-need-client-id",
  "Authenticate & Connect": "zotcloud-form-authenticate",
  "Open developer console": "zotcloud-form-console",
  "Opening browser for authorization...": "zotcloud-form-opening",
};

function translateText(node: Node): void {
  if (node.nodeType === 3) {
    const text = node.nodeValue || "";
    const id = FORM_STRINGS[text];
    const value = id ? tr(id) : localize(text);
    if (value !== id && value !== text) node.nodeValue = value;
    return;
  }
  const placeholder = (node as Element).getAttribute?.("placeholder");
  if (placeholder) {
    const value = localize(placeholder);
    if (value !== placeholder) (node as Element).setAttribute("placeholder", value);
  }
  node.childNodes.forEach(translateText);
}

export function localizeForm(form: Element): void {
  translateText(form);
  // Once per element: the observer keeps translating what is added later.
  if ((form as any).zotcloudLocalized) return;
  (form as any).zotcloudLocalized = true;
  const Observer = (form.ownerDocument.defaultView as any)?.MutationObserver;
  if (!Observer) return;
  new Observer(() => translateText(form))
    .observe(form, { childList: true, subtree: true, characterData: true });
}
