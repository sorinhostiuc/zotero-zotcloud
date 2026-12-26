import { tr } from "../utils/l10n";
import { localize } from "../utils/localize";

/**
 * Translation and keyboard access for the Cloud Browser, applied to the page
 * from outside so that its script stays untouched.
 */

const STRINGS: Record<string, string> = {
  "ZotCloud Browser": "zotcloud-browser-title",
  "Not connected": "zotcloud-status-disconnected-short",
  "Provider": "zotcloud-browser-provider",
  "Connect": "zotcloud-provider-connect",
  "Refresh": "zotcloud-browser-refresh",
  "User": "zotcloud-browser-user",
  "Pass": "zotcloud-browser-pass",
  "Folder": "zotcloud-browser-folder",
  "username": "zotcloud-browser-user-placeholder",
  "password": "zotcloud-browser-pass-placeholder",
  "Overview": "zotcloud-browser-overview",
  "Library": "zotcloud-browser-library",
  "Attachments": "zotcloud-browser-attachments",
  "Changelog": "zotcloud-browser-changelog",
  "Raw Data": "zotcloud-browser-raw",
  "Connect to a cloud provider to view sync data.": "zotcloud-browser-empty",
  "Connecting...": "zotcloud-form-connecting",
  "Connected": "zotcloud-provider-connected",
  "References": "zotcloud-browser-references",
  "From latest snapshot": "zotcloud-browser-from-snapshot",
  "Attachment Files": "zotcloud-browser-files",
  "Collections": "zotcloud-browser-collections",
  "Devices": "zotcloud-browser-devices",
  "Last Modified": "zotcloud-browser-modified",
  "Connected Devices": "zotcloud-settings-connected-devices",
  "No manifest found on server. Have you synced at least once?": "zotcloud-browser-no-manifest",
  "No snapshot found. Run a sync first.": "zotcloud-browser-no-snapshot",
  "No attachment manifest found.": "zotcloud-browser-no-attachments",
  "No changelog entries found.": "zotcloud-browser-no-changelog",
  "Search references...": "zotcloud-browser-search-references",
  "Search files...": "zotcloud-browser-search-files",
  "All types": "zotcloud-browser-all-types",
  "Title": "zotcloud-browser-col-title",
  "Authors": "zotcloud-browser-col-authors",
  "Year": "zotcloud-settings-organize-year",
  "Type": "zotcloud-browser-col-type",
  "Journal": "zotcloud-settings-organize-journal",
  "Filename": "zotcloud-browser-col-filename",
  "Cloud Path": "zotcloud-browser-col-path",
  "Size": "zotcloud-browser-col-size",
  "Item Key": "zotcloud-browser-col-key",
  "Hash": "zotcloud-browser-col-hash",
  "Uploaded": "zotcloud-browser-col-uploaded",
  "Download": "zotcloud-browser-col-download",
  "First": "zotcloud-browser-first",
  "Last": "zotcloud-browser-last",
};

/** Library data: never translated, even if it happens to read like a label. */
const USER_DATA = "td, .tl-body, .json-viewer, .device-card, select, .card-value";

function lookup(text: string): string | null {
  const bare = text.trim();
  const arrow = / [\u25B2\u25BC]$/.exec(bare)?.[0] || ""; // sorted column
  const id = STRINGS[arrow ? bare.slice(0, -arrow.length) : bare];
  const value = id ? tr(id) : localize(bare);
  return value === (id || bare) ? null : text.replace(bare, value + (id ? arrow : ""));
}

function translate(node: any): void {
  if (node.nodeType === 3) {
    const value = node.parentElement?.closest(USER_DATA) ? null : lookup(node.nodeValue || "");
    if (value !== null && value !== node.nodeValue) node.nodeValue = value;
    return;
  }
  if (node.nodeType !== 1 || node.localName === "script" || node.localName === "style") return;
  const placeholder = node.getAttribute("placeholder");
  const value = placeholder && lookup(placeholder);
  if (value && value !== placeholder) node.setAttribute("placeholder", value);
  node.childNodes.forEach(translate);
}

const CONTROLS: Array<[string, string]> = [
  [".tab", "tab"],
  [".dropdown-toggle", "button"],
  [".dropdown-item", "option"],
  ["th[data-sort]", "button"],
];

export function initBrowserPage(doc: Document): void {
  const apply = () => {
    translate(doc.body);
    for (const [selector, role] of CONTROLS) {
      doc.querySelectorAll(`${selector}:not([tabindex])`).forEach((element) => {
        element.setAttribute("tabindex", "0");
        element.setAttribute("role", role);
      });
    }
    doc.querySelectorAll(".tab").forEach(tab =>
      tab.setAttribute("aria-selected", String(tab.classList.contains("active"))));
    doc.querySelectorAll(".connect-bar input, .table-toolbar input").forEach((input) => {
      const caption = input.previousElementSibling;
      const name = caption?.localName === "label" ? caption.textContent : input.getAttribute("placeholder");
      if (name && input.getAttribute("aria-label") !== name) input.setAttribute("aria-label", name);
    });
  };

  doc.title = tr("zotcloud-browser-title");
  doc.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if ((event.key !== "Enter" && event.key !== " ") ||
        !CONTROLS.some(([selector]) => target.matches?.(selector))) return;
    event.preventDefault();
    target.click();
  });
  apply();
  const Observer = (doc.defaultView as any)?.MutationObserver;
  if (Observer) {
    new Observer(apply).observe(doc.body,
      { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class"] });
  }
}
