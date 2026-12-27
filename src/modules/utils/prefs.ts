/**
 * The only way to read a ZotCloud preference.
 *
 * Zotero.Prefs.get("extensions.zotcloud.x") reads the user branch
 * "extensions.zotero.extensions.zotcloud.x", which addon/prefs.js does not
 * populate. A missing value therefore means the documented default below; an
 * explicit `false` or `0` chosen by the user is returned as it is.
 */

export const PREF_PREFIX = "extensions.zotcloud.";

/** Mirrors addon/prefs.js (a test keeps the two equal). */
export const PREF_DEFAULTS = {
  provider: "",
  syncInterval: 300000,
  syncAttachments: true,
  maxAttachmentSize: 104857600,
  /** Decided file conflicts, for Restore. */
  decidedFileConflicts: "[]",
  syncOnStartup: true,
  syncOnChange: true,
  syncDebounceMs: 30000,
  syncStandaloneNotes: true,
  syncChildNotes: true,
  syncAnnotations: true,
  encryptData: false,
  cloudFolderPath: "/ZotCloud",
  deviceId: "",
  deviceName: "",
  snapshotInterval: 86400,
  folderOrganization: "none",
  filenamePattern: "{firstauthor} {year} - {title}",
  filenameSeparator: " ",
  starredFolder: "",
  trashedFolder: "",
  providers: "[]",
  "webdav.url": "",
  "webdav.username": "",
  "webdav._password": "",
};

export type PrefName = keyof typeof PREF_DEFAULTS;
type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends string ? string : T;

export function getPref<K extends PrefName>(name: K): Widen<(typeof PREF_DEFAULTS)[K]>;
export function getPref(name: string): any;
export function getPref(name: string): any {
  const value = Zotero.Prefs.get(PREF_PREFIX + name);
  return value === undefined ? (PREF_DEFAULTS as Record<string, unknown>)[name] : value;
}

export function setPref(name: string, value: string | number | boolean): void {
  Zotero.Prefs.set(PREF_PREFIX + name, value);
}

/**
 * Write the attachment size limit a profile has been living with, once, so that
 * it never changes under the user. Earlier versions read a missing value as "no
 * limit": a profile that already has a connection keeps that. A new one gets the
 * documented default. Call at startup, before any sync.
 */
export function settleAttachmentLimit(hasConnection: boolean): void {
  if (Zotero.Prefs.get(PREF_PREFIX + "maxAttachmentSize") !== undefined) return;
  setPref("maxAttachmentSize", hasConnection ? 0 : PREF_DEFAULTS.maxAttachmentSize);
}

/** Options a profile can leave unset, which earlier versions then treated as off or unlimited. */
const ANNOUNCED = [
  "syncAttachments",
  "syncStandaloneNotes",
  "syncChildNotes",
  "syncAnnotations",
  "syncOnStartup",
  "syncOnChange",
  // not syncInterval: without a value, older versions synced every 5 minutes too
] as const;

/**
 * Options whose documented default has just started to apply to a profile that
 * was already connected. Returns them once; later calls return nothing.
 */
export function takeNewlyDefaultedOptions(hasConnection: boolean): string[] {
  if (getPref("defaultsNoticeShown")) return [];
  setPref("defaultsNoticeShown", true);
  if (!hasConnection) return []; // a new user simply gets the defaults
  return ANNOUNCED.filter(name => Zotero.Prefs.get(PREF_PREFIX + name) === undefined);
}
