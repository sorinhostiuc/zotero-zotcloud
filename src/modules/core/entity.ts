import { ChangeEventData } from "./types";
import { isUnloaded } from "./library-data";
import { getPref } from "../utils/prefs";

/**
 * The one serializer for the sync log, the full export and the snapshots.
 *
 * An entity is a flat map of independent values, so two devices that change
 * different things about the same item can be merged value by value. Every tag,
 * collection and relation is a value of its own. Empty values are left out.
 *
 *   itemType, f:<field>, creators, t:<tag>, c:<collection key>,
 *   r:<predicate> <object>, parentKey, note, a:<annotation property>,
 *   linkMode, contentType, charset, filename, path, hash,
 *   dateAdded, dateModified, deleted, erased
 *   collections and searches: name, parentKey, conditions, deleted, erased
 */
export type Fields = Record<string, any>;
export type EntityType = "item" | "collection" | "search";

export interface EntityRef {
  /** "u" = My Library, "g<groupID>" = a group. Local library IDs differ. */
  lib: string;
  type: EntityType;
  key: string;
}

const ANNOTATION: Record<string, string> = {
  type: "annotationType", text: "annotationText", comment: "annotationComment",
  color: "annotationColor", pageLabel: "annotationPageLabel",
  sortIndex: "annotationSortIndex", position: "annotationPosition",
  authorName: "annotationAuthorName", isExternal: "annotationIsExternal",
};

export const refId = (ref: EntityRef): string => `${ref.lib}/${ref.type}/${ref.key}`;

export function parseRef(id: string): EntityRef {
  const [lib, type, key] = id.split("/");
  return { lib, type: type as EntityType, key };
}

export function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || value === false ||
    (Array.isArray(value) && value.length === 0);
}

/** Values that exist only in the sync state, not in the Zotero library. */
export const isInternal = (field: string): boolean => field === "hash" || field === "erased";

// --- Libraries ---

/** Library identity that is the same on every device; null = not synced. */
export function libOf(libraryID: number): string | null {
  if (libraryID === Zotero.Libraries.userLibraryID) return "u";
  try {
    const groupID = (Zotero as any).Groups.getGroupIDFromLibraryID(libraryID);
    return groupID ? `g${groupID}` : null;
  } catch {
    return null; // feeds
  }
}

/** Anything else in the cloud is not an object of Zotero. */
export const OBJECT_KEY = { pattern: /^[A-Z0-9]{8}$/ };

/** Local library, or null when this device lacks the group or may not edit it. */
export function libraryIDOf(lib: string): number | null {
  if (lib === "u") return Zotero.Libraries.userLibraryID;
  try {
    const libraryID = (Zotero as any).Groups.getLibraryIDFromGroupID(Number(lib.slice(1)));
    if (!libraryID) return null;
    return (Zotero.Libraries as any).get(libraryID)?.editable ? libraryID : null;
  } catch {
    return null;
  }
}

function container(type: EntityType): any {
  return type === "item" ? Zotero.Items : type === "collection" ? Zotero.Collections : (Zotero as any).Searches;
}

export function findObject(ref: EntityRef, libraryID: number): any {
  return container(ref.type).getByLibraryAndKey(libraryID, ref.key) || null;
}

/** Also of an object whose library is not loaded yet. */
export function identityOf(type: EntityType, id: number): { libraryID: number; key: string } | null {
  return container(type).getLibraryAndKeyFromID(id) || null;
}

/** Notes and annotations can be excluded in Settings. */
export function isSyncable(type: EntityType, f: Fields): boolean {
  if (type !== "item") return true;
  if (f.itemType === "annotation") return getPref("syncAnnotations");
  if (f.itemType === "note") return getPref(f.parentKey ? "syncChildNotes" : "syncStandaloneNotes");
  return true;
}

// --- Reading the library ---

const fieldNames = new Map<number, string[]>();

function fieldsOfType(itemTypeID: number): string[] {
  let names = fieldNames.get(itemTypeID);
  if (!names) {
    names = Zotero.ItemFields.getItemTypeFields(itemTypeID)
      .map((id: number) => Zotero.ItemFields.getName(id) as string);
    fieldNames.set(itemTypeID, names!);
  }
  return names!;
}

function put(f: Fields, name: string, value: any): void {
  if (!isEmpty(value)) f[name] = value;
}

/** Synchronous on purpose: nothing can change between reading and merging. */
export function readObject(type: EntityType, obj: any): Fields {
  const f: Fields = {};
  if (type === "item") readItem(obj, f);
  else {
    put(f, "name", obj.name);
    if (type === "collection") put(f, "parentKey", obj.parentKey);
    else put(f, "conditions", obj.toJSON().conditions);
  }
  put(f, "deleted", !!obj.deleted);
  return f;
}

function readItem(item: any, f: Fields): void {
  f.itemType = Zotero.ItemTypes.getName(item.itemTypeID);
  for (const name of fieldsOfType(item.itemTypeID)) {
    try {
      const value = item.getField(name);
      if (!isEmpty(value)) f[`f:${name}`] = String(value);
    } catch (err) {
      if (isUnloaded(err)) throw err; // else: not readable for this item
    }
  }
  const attachment = item.isAttachment();
  const note = item.isNote?.();
  const annotation = item.isAnnotation?.();
  if (!attachment && !note && !annotation) {
    put(f, "creators", item.getCreators().map((c: any) => ({
      firstName: c.firstName || "",
      lastName: c.lastName || "",
      creatorType: Zotero.CreatorTypes.getName(c.creatorTypeID),
      ...(c.fieldMode ? { fieldMode: 1 } : {}),
    })));
  }
  for (const tag of item.getTags()) f[`t:${tag.tag}`] = tag.type ? "auto" : "manual";
  for (const id of item.getCollections(true)) {
    const key = Zotero.Collections.get(id)?.key;
    if (key) f[`c:${key}`] = true;
  }
  const relations = item.getRelations?.() || {};
  for (const predicate of Object.keys(relations)) {
    for (const uri of ([] as string[]).concat(relations[predicate])) {
      f[`r:${predicate} ${shortenURI(uri, item.libraryID)}`] = true;
    }
  }
  put(f, "parentKey", item.parentKey);
  put(f, "dateAdded", item.dateAdded);
  put(f, "dateModified", item.dateModified);
  if (attachment || note) put(f, "note", item.getNote());
  if (annotation) {
    for (const [name, property] of Object.entries(ANNOTATION)) put(f, `a:${name}`, item[property]);
  }
  if (attachment) {
    put(f, "linkMode", Zotero.Attachments.linkModeToName(item.attachmentLinkMode));
    put(f, "contentType", item.attachmentContentType);
    put(f, "charset", item.attachmentCharset);
    const path = item.attachmentPath || "";
    if (f.linkMode === "linked_file") put(f, "path", path);
    else if (f.linkMode !== "linked_url") put(f, "filename", baseName(path.replace(/^storage:/, "")));
  }
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || "";
}

/** Item URIs contain the user's or the profile's ID, so send only the key. */
function shortenURI(uri: string, libraryID: number): string {
  try {
    const target = (Zotero as any).URI.getURIItemLibraryKey(uri);
    if (target && target.libraryID === libraryID) return `@${target.key}`;
  } catch { /* not a Zotero item */ }
  return uri;
}

function expandURI(object: string, libraryID: number): string {
  return object.startsWith("@")
    ? `${(Zotero as any).URI.getLibraryURI(libraryID)}/items/${object.slice(1)}`
    : object;
}

// --- Writing the library ---

/**
 * An existing attachment keeps its link mode and location: the file is on this
 * device's disk, and another device cannot know where.
 */
const FIXED = new Set(["linkMode", "filename", "path"]);

/** Create the object in memory. Saving is up to the caller. */
export async function createObject(ref: EntityRef, libraryID: number, f: Fields): Promise<any> {
  const Z = Zotero as any;
  const obj = ref.type === "item" ? new Z.Item(f.itemType || "document")
    : ref.type === "collection" ? new Z.Collection() : new Z.Search();
  obj.libraryID = libraryID;
  obj.key = ref.key;
  // As in Zotero's own sync: a key marks the object as existing, and every
  // setter then throws until its (empty) data counts as loaded.
  await obj.loadPrimaryData();
  return obj;
}

export interface WriteResult {
  /** Something this value refers to is not in the library yet. */
  waiting: boolean;
  changed: boolean;
  /** Set for the Trash: Zotero's getter gives the former value until the object is saved. */
  deleted?: boolean;
}

/** The object as it will be once saved. */
export function readWritten(type: EntityType, obj: any, written: WriteResult): Fields {
  const f = readObject(type, obj);
  if (written.deleted !== undefined) {
    delete f.deleted;
    put(f, "deleted", written.deleted);
  }
  return f;
}

/**
 * Bring a library object to `target`, touching only the values that differ.
 * Not Item.fromJSON(): that also moves lines out of the user's Extra field.
 * Values the library refuses are skipped; the caller compares afterwards.
 */
export function writeObject(type: EntityType, obj: any, target: Fields, isNew: boolean): WriteResult {
  const result: WriteResult = { waiting: false, changed: isNew };
  let current = isNew ? {} : readObject(type, obj);
  const differs = (name: string) => !sameValue(current[name], target[name]);
  const attempt = (action: () => void) => {
    try {
      action();
      result.changed = true;
    } catch (err) {
      Zotero.debug(`[ZotCloud] value not applied to ${obj.key}: ${err}`);
    }
  };

  if (type !== "item") {
    if (target.name && differs("name")) attempt(() => { obj.name = target.name; });
    if (type === "collection" && differs("parentKey")) {
      const parent = target.parentKey && Zotero.Collections.getByLibraryAndKey(obj.libraryID, target.parentKey);
      if (target.parentKey && !parent) result.waiting = true;
      else attempt(() => { obj.parentKey = target.parentKey || false; });
    }
    if (type === "search" && differs("conditions")) {
      attempt(() => obj.fromJSON({ name: target.name || obj.name, conditions: target.conditions || [], deleted: obj.deleted }));
    }
    if (differs("deleted")) attempt(() => { obj.deleted = result.deleted = !!target.deleted; });
    return result;
  }

  if (!isNew && target.itemType && differs("itemType")) {
    attempt(() => obj.setType(Zotero.ItemTypes.getID(target.itemType)));
    current = readObject(type, obj); // changing the type moves fields around
  }
  const names = new Set([...Object.keys(current), ...Object.keys(target)]);
  const changedPrefix = (prefix: string) => [...names].some(name => name.startsWith(prefix) && differs(name));

  if (isNew && target.itemType === "attachment") {
    attempt(() => { obj.attachmentLinkMode = target.linkMode || (target.filename ? "imported_file" : "linked_url"); });
    if (target.linkMode === "linked_file") {
      if (target.path) attempt(() => { obj.attachmentPath = target.path; });
    } else if (target.filename) attempt(() => { obj.attachmentFilename = target.filename; });
  }
  if (isNew && target["a:type"]) attempt(() => { obj.annotationType = target["a:type"]; });

  // An item with a parent cannot be in collections, so leave them first.
  if (changedPrefix("c:") && !target.parentKey) {
    const ids: number[] = [];
    for (const name of Object.keys(target)) {
      if (!name.startsWith("c:")) continue;
      const collection = Zotero.Collections.getByLibraryAndKey(obj.libraryID, name.slice(2));
      if (collection) ids.push(collection.id);
      else result.waiting = true;
    }
    if (!obj.parentKey) attempt(() => obj.setCollections(ids));
  }
  if (differs("parentKey")) {
    if (target.parentKey && !Zotero.Items.getByLibraryAndKey(obj.libraryID, target.parentKey)) result.waiting = true;
    else {
      if (target.parentKey && !isNew && obj.getCollections(true).length) attempt(() => obj.setCollections([]));
      attempt(() => { obj.parentKey = target.parentKey || false; });
    }
  }

  for (const name of names) {
    if (!differs(name) || FIXED.has(name) || isInternal(name)) continue;
    const value = target[name];
    if (name.startsWith("f:")) attempt(() => obj.setField(name.slice(2), value ?? ""));
    else if (name.startsWith("a:") && name !== "a:type") {
      if (!isEmpty(value) || !isNew) attempt(() => { obj[ANNOTATION[name.slice(2)]] = value ?? ""; });
    } else if (name === "creators") attempt(() => obj.setCreators(value || []));
    else if (name === "note") attempt(() => obj.setNote(value || ""));
    else if (name === "contentType") attempt(() => { obj.attachmentContentType = value || ""; });
    else if (name === "charset") attempt(() => { obj.attachmentCharset = value || ""; });
    else if (name === "deleted") attempt(() => { obj.deleted = result.deleted = !!value; });
    else if ((name === "dateAdded" || name === "dateModified") && value) attempt(() => { obj[name] = value; });
  }
  if (changedPrefix("t:")) {
    attempt(() => obj.setTags(Object.keys(target).filter(name => name.startsWith("t:"))
      .map(name => ({ tag: name.slice(2), ...(target[name] === "auto" ? { type: 1 } : {}) }))));
  }
  if (changedPrefix("r:")) {
    const relations: Record<string, string[]> = {};
    for (const name of Object.keys(target)) {
      if (!name.startsWith("r:")) continue;
      const space = name.indexOf(" ");
      (relations[name.slice(2, space)] ||= []).push(expandURI(name.slice(space + 1), obj.libraryID));
    }
    attempt(() => obj.setRelations(relations));
  }
  return result;
}

export function sameValue(a: any, b: any): boolean {
  if (isEmpty(a) || isEmpty(b)) return isEmpty(a) && isEmpty(b);
  return a === b || (typeof a === "object" && JSON.stringify(a) === JSON.stringify(b));
}

// --- Wire format (readable by 0.1.11) ---

export function toData(type: EntityType, f: Fields): ChangeEventData {
  const data: ChangeEventData = { fields: {} };
  const fields = data.fields!;
  if (type === "item") {
    data.creators = f.creators || [];
    data.tags = [];
    data.collections = [];
  } else if (type === "collection") fields.parentKey = f.parentKey || null;

  for (const name of Object.keys(f)) {
    const value = f[name];
    if (name.startsWith("f:")) fields[name.slice(2)] = value;
    else if (name.startsWith("t:")) data.tags!.push({ tag: name.slice(2), ...(value === "auto" ? { type: 1 } : {}) });
    else if (name.startsWith("c:")) data.collections!.push(name.slice(2));
    else if (name.startsWith("r:")) {
      const space = name.indexOf(" ");
      ((data.relations ||= {})[name.slice(2, space)] ||= []).push(name.slice(space + 1));
    } else if (name.startsWith("a:")) ((data.annotationData ||= { type: "", position: "{}" }) as any)[name.slice(2)] = value;
    else if (name === "itemType" || name === "name" || name === "conditions") fields[name] = value;
    else if (name === "note") data.noteContent = value;
    else if (name === "path") data.linkedPath = value;
    else if (name === "hash") data.attachmentHash = value;
    else if (name === "parentKey") { if (type === "item") data.parentKey = value; }
    else if (name !== "creators") (data as any)[name] = value;
  }
  // 0.1.11 leaves an old note in place when the payload has none.
  if (f.itemType === "note" && !data.noteContent) data.noteContent = "";
  if (f.filename) data.attachmentPath = f.filename;
  return data;
}

export interface ParsedData {
  f: Fields;
  /** Values 0.1.11 does not send; their absence says nothing. */
  isKnown: (name: string) => boolean;
}

const SAFE_NAME = /^(?!__proto__$|constructor$|prototype$)[A-Za-z][A-Za-z0-9]*$/;

export function fromData(type: EntityType, key: string, data: ChangeEventData, legacy = false): ParsedData {
  const f: Fields = {};
  const d = (data && typeof data === "object" ? data : {}) as any;
  const fields = d.fields || {};
  if (type !== "item") {
    put(f, "name", fields.name);
    if (type === "collection") put(f, "parentKey", fields.parentKey);
    else put(f, "conditions", fields.conditions);
  } else {
    put(f, "itemType", fields.itemType);
    for (const name of Object.keys(fields)) {
      if (name !== "itemType" && SAFE_NAME.test(name) && !isEmpty(fields[name])) f[`f:${name}`] = String(fields[name]);
    }
    if (Array.isArray(d.creators)) {
      put(f, "creators", d.creators.map((c: any) => ({
        firstName: String(c.firstName || ""),
        lastName: String(c.lastName || ""),
        creatorType: String(c.creatorType || ""),
        ...(c.fieldMode ? { fieldMode: 1 } : {}),
      })));
    }
    for (const tag of d.tags || []) if (tag?.tag) f[`t:${tag.tag}`] = tag.type ? "auto" : "manual";
    for (const collection of d.collections || []) f[`c:${collection}`] = true;
    for (const predicate of Object.keys(d.relations || {})) {
      for (const object of ([] as string[]).concat(d.relations[predicate])) f[`r:${predicate} ${object}`] = true;
    }
    put(f, "parentKey", d.parentKey);
    put(f, "note", d.noteContent);
    for (const name of Object.keys(ANNOTATION)) {
      // 0.1.11 fills in "{}" when an annotation has no position.
      if (d.annotationData && !(name === "position" && d.annotationData[name] === "{}")) {
        put(f, `a:${name}`, d.annotationData[name]);
      }
    }
    for (const name of ["linkMode", "contentType", "charset", "filename", "dateAdded", "dateModified"]) put(f, name, d[name]);
    put(f, "path", d.linkedPath);
    put(f, "hash", d.attachmentHash);
    if (legacy && f.itemType === "attachment") guessAttachment(f, key, d.attachmentPath);
  }
  put(f, "deleted", d.deleted);
  put(f, "erased", d.erased);

  const isKnown = !legacy ? () => true : (name: string) => {
    if (type !== "item") return name === "name" || name === "parentKey";
    if (name.startsWith("r:") || ["dateAdded", "dateModified", "deleted", "erased", "path", "hash", "charset",
      "linkMode", "contentType", "filename", "a:authorName", "a:isExternal"].includes(name)) return false;
    if (name === "note") return d.noteContent !== undefined;
    if (name.startsWith("a:")) return !!d.annotationData;
    return true;
  };
  return { f, isKnown };
}

/** 0.1.11 often sends only the local path, so work out the kind of attachment. */
function guessAttachment(f: Fields, key: string, path?: string): void {
  if (path && (f.linkMode === "linked_file" || (!f.linkMode && !isStoragePath(path, key)))) {
    f.linkMode = "linked_file";
    f.path = path;
    delete f.filename;
    return;
  }
  if (path && !f.filename) f.filename = baseName(path);
  if (!f.linkMode) f.linkMode = f.filename ? "imported_file" : "linked_url";
  if (!f.contentType && f.filename) f.contentType = guessContentType(f.filename);
}

function isStoragePath(path: string, key: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.length === 1 || parts[parts.length - 2] === key;
}

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf", html: "text/html", htm: "text/html", txt: "text/plain", rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  epub: "application/epub+zip", djvu: "image/vnd.djvu", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", tiff: "image/tiff", csv: "text/csv", xml: "application/xml", json: "application/json",
};

function guessContentType(filename: string): string {
  return CONTENT_TYPES[(filename.split(".").pop() || "").toLowerCase()] || "application/octet-stream";
}
