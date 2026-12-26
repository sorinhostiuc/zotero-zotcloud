import { CloudProvider } from "../providers/provider";
import { computeHash } from "../crypto/hashing";
import { ConflictError, NotFoundError } from "../utils/errors";
import { log, logError } from "../utils/logger";
import { normalizeCloudFolder, safeRelative } from "../utils/remote-path";
import { errorMessage, withRetry } from "../utils/transfer";
import { AttachmentSync } from "./attachment-sync";
import {
  allPaths, AttachmentManifest, companionPath, currentVersions, dropOldPath, entryPath, isMarked, isTaken,
  ManifestEntry, MANIFEST_PATH, olderVersions, ownersOf,
} from "./attachment-manifest";
import { EntityState, isGone, merge, stateOf } from "./conflict-resolver";
import { FileState } from "./file-state";
import { CLEANUP_GRACE_MS, contentMark, copyMark, MarkAges, UncertainClockError } from "./mark-ages";
import { Operation, OperationJournal, OwnedFile } from "./operation-journal";
import { PendingDownloads } from "./pending-downloads";
import { PendingUploads } from "./pending-uploads";
import { CancelToken, TransferCancelledError } from "./transfer-monitor";
import { ChangeEvent, CloudManifest, FileMetadata } from "./types";

/**
 * Every operation that can remove cloud files: Push, cleanup and Delete cloud
 * data. The rules are the same for all of them:
 * - only files ZotCloud wrote are ever touched, recognised by exact name; the
 *   root of the storage is refused;
 * - what will be removed is an exact list, taken from a complete listing. Any
 *   answer that is not definite stops the operation before it removes anything;
 * - if the cloud is no longer as it was when the list was made, nothing is removed;
 * - new data is uploaded and verified first, removing comes last;
 * - each step is in the journal before it happens.
 */

export interface CloudTarget {
  key: string;
  provider: CloudProvider;
  cloudFolder: string;
  attachmentSync: AttachmentSync;
}

type FileKind = "changelog" | "group-log" | "snapshot" | "attachment" | "companion" | "attachment-list" | "manifest";

export interface InventoryFile extends OwnedFile {
  kind: FileKind;
}

export interface CloudInventory {
  folder: string;
  owned: InventoryFile[];
  /** Everything else in the folder. Never touched. */
  foreign: string[];
  attachments: AttachmentManifest;
  manifest: CloudManifest | null;
  manifestVersion: string | null;
  attachmentsVersion: string | null;
  fingerprint: string;
}

export interface CloudFile {
  hash: string;
  name: string;
  size: number;
  path: string;
  reason: "not-on-this-computer" | "item-removed" | "old-version";
  removedAt?: string;
  /** Cleanup: when it can be removed. Absent if it is not marked yet. */
  removableAt?: string;
}

/** ".trash": changes that old versions must not read. */
const BATCH_NAME = /^\d+[-\w]*\.(json|trash)$/;
/** Changes in group libraries. A push replaces My Library only, so it leaves them. */
const GROUP_NAME = /^\d+[-\w]*\.group$/;
/** Next to a snapshot: who made it, and what it knows to be deleted. */
const SNAPSHOT_NAME = /^\d+[-\w]*(\.json|\.meta\.json|\.deleted)$/;

// --- Inventory ---

/** List a folder; a definite "not found" is an empty folder. */
async function listFolder(provider: CloudProvider, path: string): Promise<FileMetadata[]> {
  try {
    return await provider.list(path);
  } catch (err) {
    if (err instanceof NotFoundError) return [];
    throw err;
  }
}

async function readManifest(
  provider: CloudProvider, folder: string,
): Promise<{ manifest: CloudManifest | null; manifestVersion: string | null }> {
  let answer;
  try {
    answer = await provider.readVersioned(`${folder}/manifest.json`);
  } catch (err) {
    if (err instanceof NotFoundError) return { manifest: null, manifestVersion: null };
    throw err;
  }
  let manifest: CloudManifest | null = null;
  try {
    manifest = JSON.parse(new TextDecoder().decode(answer.data));
  } catch { /* checked below */ }
  if (!manifest || typeof manifest !== "object") throw new Error("manifest.json in the cloud is damaged");
  return { manifest, manifestVersion: answer.version };
}

/** The change logs and snapshots that are in the folder now. */
async function listLogs(provider: CloudProvider, folder: string): Promise<InventoryFile[]> {
  const logs: InventoryFile[] = [];
  const add = (kind: FileKind, directory: string, names: RegExp, files: FileMetadata[]) => {
    for (const f of files) {
      if (!f.isDirectory && names.test(f.name)) logs.push({ kind, path: `${directory}/${f.name}`, size: f.size });
    }
  };
  for (const device of await listFolder(provider, `${folder}/changelog`)) {
    if (!device.isDirectory || device.name.includes("/")) continue;
    const directory = `${folder}/changelog/${safeRelative(device.name)}`;
    const files = await listFolder(provider, directory);
    add("changelog", directory, BATCH_NAME, files);
    add("group-log", directory, GROUP_NAME, files);
  }
  add("snapshot", `${folder}/snapshots`, SNAPSHOT_NAME, await listFolder(provider, `${folder}/snapshots`));
  return logs;
}

/** Everything in the cloud folder, sorted into "ours" and "not ours". Throws if any part is not certain. */
export async function takeInventory(target: CloudTarget): Promise<CloudInventory> {
  const { provider } = target;
  const folder = normalizeCloudFolder(target.cloudFolder); // refuses "/"
  const owned: InventoryFile[] = [];
  const foreign: string[] = [];
  const add = (kind: FileKind, path: string, file: FileMetadata) =>
    owned.push({ kind, path, size: file.size, ...(file.etag ? { etag: file.etag } : {}) });
  // Some services allow names that cannot be part of a path.
  const pathOf = (parent: string, file: FileMetadata): string | null => {
    try {
      return file.name.includes("/") ? null : `${parent}/${safeRelative(file.name)}`;
    } catch { return null; }
  };
  const each = async (parent: string, visit: (path: string, file: FileMetadata) => Promise<void> | void) => {
    for (const file of await listFolder(provider, parent)) {
      const path = pathOf(parent, file);
      if (path === null) foreign.push(`${parent}/${file.name}`);
      else await visit(path, file);
    }
  };

  const { manifest: attachments, version: attachmentsVersion } = await target.attachmentSync.manifests.readRaw();
  const listed = new Map<string, FileKind>([[`${folder}/${MANIFEST_PATH}`, "attachment-list"]]);
  for (const [hash, entry] of Object.entries(attachments.files)) {
    try {
      for (const path of allPaths(hash, entry)) listed.set(`${folder}/${path}`, "attachment");
      for (const file of Object.values(entry.companions || {}).flat()) {
        listed.set(`${folder}/${companionPath(file.hash)}`, "companion");
      }
    } catch (err) {
      logError("Ignoring an entry of the attachment manifest", err); // its file stays foreign
    }
  }

  let hasManifest = false;
  await each(folder, async (path, file) => {
    if (!file.isDirectory) {
      if (file.name === "manifest.json") { hasManifest = true; add("manifest", path, file); }
      else foreign.push(path);
    } else if (file.name === "changelog") {
      await each(path, async (devicePath, device) => {
        if (!device.isDirectory) { foreign.push(devicePath); return; }
        await each(devicePath, (batchPath, batch) => {
          if (!batch.isDirectory && BATCH_NAME.test(batch.name)) add("changelog", batchPath, batch);
          else if (!batch.isDirectory && GROUP_NAME.test(batch.name)) add("group-log", batchPath, batch);
          else foreign.push(batchPath);
        });
      });
    } else if (file.name === "snapshots") {
      await each(path, (snapshotPath, snapshot) => {
        if (!snapshot.isDirectory && SNAPSHOT_NAME.test(snapshot.name)) add("snapshot", snapshotPath, snapshot);
        else foreign.push(snapshotPath);
      });
    } else if (file.name === "attachments") {
      const visit = async (attachmentPath: string, attachment: FileMetadata): Promise<void> => {
        const kind = listed.get(attachmentPath);
        if (attachment.isDirectory) await each(attachmentPath, visit);
        else if (kind) add(kind, attachmentPath, attachment);
        else foreign.push(attachmentPath);
      };
      await each(path, visit);
    } else foreign.push(`${path}/`);
  });

  const { manifest, manifestVersion } = hasManifest
    ? await readManifest(provider, folder) : { manifest: null, manifestVersion: null };

  // The time is left out: some servers do not report one.
  const facts = owned.map(f => `${f.path}|${f.size}|${f.etag || ""}`).sort();
  const fingerprint = await computeHash(new TextEncoder().encode(
    JSON.stringify([facts, attachmentsVersion, manifestVersion]),
  ));
  return { folder, owned, foreign: foreign.sort(), attachments, manifest, manifestVersion, attachmentsVersion, fingerprint };
}

function assertUnchanged(inventory: CloudInventory, fingerprint: string): void {
  if (inventory.fingerprint !== fingerprint) throw new ConflictError(inventory.folder);
}

// --- Plans ---

export interface PushTargetPlan {
  key: string;
  folder: string;
  fingerprint: string;
  replaces: { changelogs: number; snapshots: number; itemsOnlyInCloud: string[] };
  attachmentsOnlyInCloud: CloudFile[];
  foreign: string[];
}

export interface PushPlan {
  connections: PushTargetPlan[];
  /** What the push replaces in the cloud. itemsOnlyInCloud: titles of items this computer does not have. */
  replaces: { changelogs: number; snapshots: number; itemsOnlyInCloud: string[] };
  /** Kept, unless the user approves exactly this list. */
  attachmentsOnlyInCloud: CloudFile[];
  /** Reasons why the push would be refused now. */
  blockers: string[];
}

export interface RemovalTargetPlan {
  key: string;
  folder: string;
  fingerprint: string;
  files: CloudFile[];
  /** Every path that will be removed now. A cleanup only marks the other `files`. */
  remove: string[];
  /** Files in the folder that are not ZotCloud's and stay. */
  foreign: string[];
  blockers?: string[];
}

export interface RemovalPlan {
  connections: RemovalTargetPlan[];
  blockers: string[];
}

function describe(folder: string, hash: string, entry: ManifestEntry, reason: CloudFile["reason"]): CloudFile {
  return {
    hash, name: entry.originalName || hash, size: entry.size, path: `${folder}/${entryPath(hash, entry)}`, reason,
    ...(entry.removedAt ? { removedAt: entry.removedAt } : {}),
  };
}

const itemHere = (key: string) => Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, key);

function reasonFor(files: AttachmentManifest["files"], hash: string, current: Map<string, string>): CloudFile["reason"] {
  const entry = files[hash];
  if (entry.removedAt) return "item-removed";
  const isOld = ownersOf(entry).length > 0 && ownersOf(entry).every((key) => {
    const now = current.get(key);
    return now && now !== hash && olderVersions(files, now, key).includes(hash);
  });
  return isOld ? "old-version" : "not-on-this-computer";
}

/** Contents of the attachment files that exist on this computer. */
export async function localHashes(items: any[]): Promise<Set<string>> {
  const hashes = new Set<string>();
  for (const item of items) {
    if (!item.isAttachment()) continue;
    let path: string | false = false;
    try { path = await item.getFilePathAsync(); } catch { /* no file */ }
    if (path && await IOUtils.exists(path)) hashes.add((await FileState.read(item.libraryID, item.key, path)).hash);
  }
  return hashes;
}

interface KnownItem {
  exists: boolean;
  at: number;
  title: string;
  /** Contents of its file: two while a file conflict is open. */
  hashes: string[];
  /** Of a group library. A push leaves those alone. */
  group: boolean;
}

/**
 * What the change logs and snapshots of all devices say about each item. An
 * item exists unless its newest entry is a deletion. Every file is read once;
 * one that cannot be read or understood is an error, not "nothing".
 */
export class CloudItems {
  private read = new Map<string, ChangeEvent[]>();
  readonly items = new Map<string, KnownItem>();
  /** Contents that existing items use. */
  readonly hashes = new Set<string>();

  constructor(private provider: CloudProvider) {}

  async refresh(files: Array<{ path: string; size: number }>): Promise<this> {
    let changed = false;
    for (const { path, size } of files) {
      if (path.endsWith(".meta.json") || this.read.has(`${path}|${size}`)) continue;
      const events = JSON.parse(new TextDecoder().decode(await this.provider.download(path)));
      if (!Array.isArray(events)) throw new Error(`Not a valid ZotCloud file: ${path}`);
      this.read.set(`${path}|${size}`, events);
      changed = true;
    }
    if (!changed) return this;
    this.items.clear();
    this.hashes.clear();
    // Versions with their history are merged as a sync does it. An entry of an
    // old version counts by its time, unless that history already covers it.
    const histories = new Map<string, { state: EntityState; clock: Record<string, number> }>();
    const old = new Map<string, ChangeEvent[]>();
    const events = Array.from(this.read.values()).flat().filter(event => event?.entityType === "item");
    for (const event of events) {
      const key = event.entityKey;
      const group = event.groupID !== undefined;
      const known = this.items.get(key);
      if (known) known.group &&= group;
      else this.items.set(key, { exists: false, at: -1, title: key, hashes: [], group });
      const state = event.sync && stateOf(event);
      if (state) {
        const history = histories.get(key) || { state, clock: {} };
        for (const [device, counter] of Object.entries(event.vectorClock || {})) {
          history.clock[device] = Math.max(history.clock[device] || 0, counter);
        }
        histories.set(key, { ...history, state: merge(history.state, state) });
      } else old.set(key, [...old.get(key) || [], event]);
    }
    for (const [key, known] of this.items) {
      const { state, clock } = histories.get(key) || {};
      if (state) {
        known.exists = !isGone(state);
        known.title = String(state.f["f:title"] || state.f.filename || key);
        known.hashes = [state.f.hash, ...(state.x?.hash || []).map(other => other.v)].filter(Boolean);
      }
      let exists = false, hash: string | undefined, hashAt = -1;
      for (const event of old.get(key) || []) {
        const counter = Number(event.vectorClock?.[event.deviceId]) || 0;
        if (clock && counter && counter <= (clock[event.deviceId] || 0)) continue;
        const at = event.timestamp || 0;
        // At the same time: existing wins.
        if (at > known.at || (at === known.at && event.type !== "delete")) {
          known.at = at;
          exists = event.type !== "delete";
          if (!state) known.title = String(event.data?.fields?.title || event.data?.filename || known.title);
        }
        if (event.data?.attachmentHash && at >= hashAt) {
          hashAt = at;
          hash = event.data.attachmentHash;
        }
      }
      known.exists ||= exists;
      if (hash) known.hashes.push(hash);
    }
    for (const { exists, hashes } of this.items.values()) if (exists) for (const hash of hashes) this.hashes.add(hash);
    return this;
  }
}

const isLog = (f: InventoryFile) => f.kind === "changelog" || f.kind === "group-log" || f.kind === "snapshot";

export async function planPushTarget(target: CloudTarget, here: Set<string>): Promise<PushTargetPlan> {
  const inventory = await takeInventory(target);
  const { files } = inventory.attachments;
  const current = currentVersions(files);
  const count = (kind: FileKind) => inventory.owned.filter(f => f.kind === kind && /\.(json|trash)$/.test(f.path) && !f.path.endsWith(".meta.json")).length;
  const present = new Set(inventory.owned.map(f => f.path));
  return {
    key: target.key,
    folder: inventory.folder,
    fingerprint: inventory.fingerprint,
    replaces: {
      changelogs: count("changelog"),
      snapshots: count("snapshot"),
      itemsOnlyInCloud: Array.from((await new CloudItems(target.provider).refresh(inventory.owned.filter(isLog))).items)
        .filter(([key, item]) => item.exists && !item.group && !itemHere(key))
        .map(([, item]) => item.title),
    },
    attachmentsOnlyInCloud: listable(files)
      .filter(hash => !here.has(hash))
      .map(hash => describe(inventory.folder, hash, files[hash], reasonFor(files, hash, current)))
      .filter(file => present.has(file.path)),
    foreign: inventory.foreign,
  };
}

/** Entries whose path can be trusted. */
function listable(files: AttachmentManifest["files"]): string[] {
  return Object.keys(files).filter((hash) => {
    try { return !!entryPath(hash, files[hash]); } catch { return false; }
  });
}

/** The files of these entries and of their companions that no other entry needs. */
function pathsOf(folder: string, files: AttachmentManifest["files"], hashes: Set<string>): string[] {
  const needed = new Set<string>();
  const paths = new Set<string>();
  for (const hash of listable(files)) {
    const entry = files[hash];
    const own = [...allPaths(hash, entry),
      ...Object.values(entry.companions || {}).flat().map(c => companionPath(c.hash))];
    for (const path of own) (hashes.has(hash) ? paths : needed).add(`${folder}/${path}`);
  }
  return Array.from(paths).filter(path => !needed.has(path));
}

/** Written into manifest.json by versions that respect marks and never write back an old list. */
export const PROTOCOL = 2;

/** Why nobody can say whether a file is still in use, or null. */
function cleanupBlocker(folder: string, manifest: CloudManifest | null, logs: InventoryFile[], me: string): string | null {
  const known = manifest?.devices || {};
  const writers = logs.filter(f => f.kind !== "snapshot").map(f => f.path.slice(folder.length + 1).split("/")[1]);
  const names = Array.from(new Set([...Object.keys(known), ...writers]))
    .filter(id => id !== me && !((known[id]?.protocol ?? 0) >= PROTOCOL))
    .map(id => known[id] ? `${known[id].name || id} (last seen ${String(known[id].lastSeen || "?").slice(0, 10)})` : id);
  if (!names.length) return null;
  return `The cloud folder is also used by an older version of ZotCloud, or by a computer that is not in the list: ${names.join(", ")}. ` +
    "Older versions can overwrite the list of files, so it is not certain which ones are still in use. " +
    "Nothing was removed. Update ZotCloud there and sync, then try again.";
}

/** Contents used by items of this computer, whatever the cloud list says. The Trash counts. */
async function usedHere(connection: string): Promise<Set<string>> {
  const libraryID = Zotero.Libraries.userLibraryID;
  const synced = await FileState.allSynced(connection, libraryID);
  const local = await FileState.allLocal(libraryID);
  const used = new Set<string>();
  for (const key of new Set([...synced.keys(), ...local.keys()])) {
    if (!itemHere(key)) continue;
    // The last known content; the one before an edit is an old version.
    used.add((local.get(key) || synced.get(key))!.hash);
  }
  for (const entry of [...await PendingUploads.all(connection), ...await PendingDownloads.all(connection)]) {
    if (entry.hash && itemHere(entry.itemKey)) used.add(entry.hash);
  }
  return used;
}

interface Unused {
  /** No item of any device uses these contents. */
  hashes: Set<string>;
  /** Second copies of contents that are also elsewhere. */
  copies: Array<{ path: string; hash: string; mark: string }>;
}

/**
 * What nothing refers to: not this library, not any change log or snapshot,
 * not the attachment list. An old version counts only while the file of the
 * present version is certainly in the cloud.
 */
async function findUnused(
  target: CloudTarget, folder: string, files: AttachmentManifest["files"], items: CloudItems,
  isPresent: (path: string, size: number) => Promise<boolean>, only?: Set<string>,
): Promise<Unused> {
  const current = currentVersions(files);
  const used = await usedHere(target.key);
  for (const c of await FileState.conflicts()) { used.add(c.localHash); used.add(c.remoteHash); }
  const hashes = new Set<string>();
  const copies: Unused["copies"] = [];
  const hasFile = (hash: string) => isPresent(`${folder}/${entryPath(hash, files[hash])}`, files[hash].size);
  for (const hash of listable(files)) {
    if (only && !only.has(hash)) continue;
    const entry = files[hash];
    for (const [path, at] of Object.entries(entry.oldPaths || {})) {
      if (path !== entryPath(hash, entry) && allPaths(hash, entry).includes(path) && await hasFile(hash)) {
        copies.push({ path, hash, mark: copyMark(hash, path, at) });
      }
    }
    if (used.has(hash) || items.hashes.has(hash)) continue;
    const reason = reasonFor(files, hash, current);
    if (reason === "item-removed") {
      if (ownersOf(entry).some(key => itemHere(key) || items.items.get(key)?.exists)) continue;
    } else if (reason === "old-version") {
      const newer = ownersOf(entry).map(key => current.get(key)!);
      if (!(await Promise.all(newer.map(async h => !isMarked(files[h]) && await hasFile(h)))).every(Boolean)) continue;
    } else continue;
    hashes.add(hash);
  }
  return { hashes, copies };
}

/** What may go now: unused, and marked long enough ago. */
function duePaths(folder: string, files: AttachmentManifest["files"], unused: Unused, ages: MarkAges): Set<string> {
  const due = new Set(Array.from(unused.hashes).filter(hash => ages.isDue(contentMark(hash, files[hash]))));
  const copies = unused.copies
    .filter(({ path, hash, mark }) => ages.isDue(mark) && !isTaken(files, path, hash)).map(({ path }) => `${folder}/${path}`);
  return new Set([...pathsOf(folder, files, due), ...copies]);
}

async function unusedIn(target: CloudTarget, inventory: CloudInventory): Promise<Unused> {
  const present = new Map(inventory.owned.map(f => [f.path, f.size]));
  return findUnused(
    target, inventory.folder, inventory.attachments.files,
    await new CloudItems(target.provider).refresh(inventory.owned.filter(isLog)),
    async (path, size) => present.get(path) === size,
  );
}

/** Files of items erased from the library, and versions that were replaced. */
export async function planCleanupTarget(target: CloudTarget): Promise<RemovalTargetPlan> {
  const inventory = await takeInventory(target);
  const { folder, attachments: { files } } = inventory;
  let blocker = cleanupBlocker(folder, inventory.manifest, inventory.owned.filter(isLog), target.attachmentSync.deviceId);
  let ages: MarkAges | null = null;
  if (!blocker) {
    try {
      ages = await MarkAges.open(target.key, target.provider, folder);
      await ages.observe(files);
    } catch (err) {
      if (!(err instanceof UncertainClockError)) throw err;
      blocker = err.message;
    }
  }
  const current = currentVersions(files);
  const unused = ages ? await unusedIn(target, inventory) : { hashes: new Set<string>(), copies: [] };
  const due = ages ? duePaths(folder, files, unused, ages) : new Set<string>();
  return {
    key: target.key,
    folder,
    fingerprint: inventory.fingerprint,
    files: Array.from(unused.hashes).map((hash) => {
      const removableAt = ages!.dueAt(contentMark(hash, files[hash]));
      return {
        ...describe(folder, hash, files[hash], reasonFor(files, hash, current)),
        ...(removableAt ? { removableAt } : {}),
      };
    }),
    remove: inventory.owned.map(f => f.path).filter(path => due.has(path)),
    foreign: inventory.foreign,
    ...(blocker ? { blockers: [blocker] } : {}),
  };
}

const DELETE_ORDER: FileKind[] = ["changelog", "group-log", "snapshot", "attachment", "companion", "attachment-list", "manifest"];

export async function planDeleteTarget(target: CloudTarget): Promise<RemovalTargetPlan> {
  const inventory = await takeInventory(target);
  const { files } = inventory.attachments;
  const current = currentVersions(files);
  return {
    key: target.key,
    folder: inventory.folder,
    fingerprint: inventory.fingerprint,
    files: listable(files).map(hash => describe(inventory.folder, hash, files[hash], reasonFor(files, hash, current))),
    remove: DELETE_ORDER.flatMap(kind => inventory.owned.filter(f => f.kind === kind).map(f => f.path)),
    foreign: inventory.foreign,
  };
}

// --- Removing ---

export interface RemovalResult {
  removed: string[];
  /** Still in the cloud, with the reason. */
  failed: Array<{ path: string; error: string }>;
  /** Cleanup: files marked for a later one. */
  marked?: { files: number; until: string };
}

/** Why a file must stay after all, asked right before each attempt to remove it. */
type Check = (path: string) => Promise<string | null>;

async function versionOf(provider: CloudProvider, path: string): Promise<string | null> {
  try {
    return (await provider.readVersioned(path)).version;
  } catch (err) {
    if (err instanceof NotFoundError) return null;
    throw err;
  }
}

/**
 * Other devices do not stop while files are removed. What remains between this
 * check and the request is covered by uploadAll(): nobody starts to use a
 * marked file.
 */
function checkFor(target: CloudTarget, op: Operation, ages: MarkAges | null): Check {
  const { provider } = target;
  const { folder, lists } = op.data;
  if (op.kind === "delete") {
    return async (path) => {
      const paths: Array<[string, string | null | undefined]> = [
        [`${folder}/${MANIFEST_PATH}`, lists?.attachments], [`${folder}/manifest.json`, lists?.manifest],
      ];
      // The lists themselves go last, one after the other.
      const own = paths.filter(([list]) => list === path);
      for (const [list, version] of own.length ? own : paths) {
        if (await versionOf(provider, list) !== version) return "another computer used the cloud folder meanwhile; it was kept";
      }
      return null;
    };
  }
  if (op.kind === "push") return async () => null; // replaced logs: nobody writes those again
  const items = new CloudItems(provider);
  const hashes = new Set(op.data.removeHashes);
  return async (path) => {
    const logs = await listLogs(provider, folder);
    const devices = await readManifest(provider, folder);
    const blocker = cleanupBlocker(folder, devices.manifest, logs, target.attachmentSync.deviceId);
    if (blocker) return blocker;
    await items.refresh(logs);
    // Last, so that nothing comes between it and the request.
    const { files } = (await target.attachmentSync.manifests.readRaw()).manifest;
    const isPresent = async (file: string, size: number) => {
      try {
        return (await provider.getFileInfo(file)).size === size;
      } catch (err) {
        if (err instanceof NotFoundError) return false;
        throw err;
      }
    };
    const unused = await findUnused(target, folder, files, items, isPresent, hashes);
    return ages && duePaths(folder, files, unused, ages).has(path) ? null : "it is in use again and was kept";
  };
}

/**
 * Remove op.data.remove. Every file is compared with the listing the user
 * approved right before; one that changed is kept. What fails stays in the
 * journal, so that the user hears of it; the list is never executed again.
 */
async function removeFiles(
  target: CloudTarget, op: Operation, token: CancelToken, ages: MarkAges | null = null,
): Promise<RemovalResult> {
  const result: RemovalResult = { removed: [], failed: [] };
  const check = checkFor(target, op, ages);
  const now = new Map((await takeInventory(target)).owned.map(f => [f.path, f]));
  const remaining: OwnedFile[] = [];
  const kept: string[] = [];
  let stop: unknown = null;
  const isList = (path: string) =>
    path === `${op.data.folder}/${MANIFEST_PATH}` || path === `${op.data.folder}/manifest.json`;
  for (const file of op.data.remove) {
    if (stop !== null || token.cancelled) { remaining.push(file); continue; }
    const present = now.get(file.path);
    if (!present) { result.removed.push(file.path); continue; } // already gone
    if (present.size !== file.size || (file.etag && present.etag && present.etag !== file.etag)) {
      kept.push(file.path);
      result.failed.push({ path: file.path, error: "it was changed by another device and was kept" });
      continue;
    }
    if (op.kind === "delete" && isList(file.path)) {
      // Without the lists the files that are left could no longer be recognised as ZotCloud's.
      const wanted = new Set(result.removed);
      if (result.failed.length || remaining.length ||
          (await takeInventory(target)).owned.some(f => wanted.has(f.path) && !isList(f.path))) {
        remaining.push(file);
        continue;
      }
    }
    try {
      const reason = await withRetry(async () => {
        const inUse = await check(file.path);
        if (inUse === null) await target.provider.delete(file.path);
        return inUse;
      }, token);
      if (reason === null) result.removed.push(file.path);
      else {
        kept.push(file.path);
        result.failed.push({ path: file.path, error: reason });
      }
    } catch (err) {
      remaining.push(file);
      if (err instanceof TransferCancelledError) stop = err;
      else result.failed.push({ path: file.path, error: errorMessage(err) });
    }
    // So that the journal says what is really left after a crash.
    op.data.remove = [...remaining, ...op.data.remove.slice(op.data.remove.indexOf(file) + 1)];
    await OperationJournal.save(op);
  }
  op.data.remove = remaining;
  await OperationJournal.save(op);

  // A service may answer "deleted" without doing it.
  const after = new Set((await takeInventory(target)).owned.map(f => f.path));
  const refused = result.removed.filter(path => after.has(path));
  if (refused.length) {
    result.removed = result.removed.filter(path => !after.has(path));
    for (const path of refused) {
      result.failed.push({ path, error: "the service reported it as deleted, but it is still there" });
      const file = now.get(path);
      if (file) op.data.remove.push({ path, size: file.size, ...(file.etag ? { etag: file.etag } : {}) });
    }
    await OperationJournal.save(op);
  }

  // Entries leave the manifest only after their files are really gone.
  if (op.kind === "cleanup") {
    const deviceId = target.attachmentSync.deviceId;
    const at = new Date().toISOString();
    await target.attachmentSync.manifests.update((manifest) => {
      let changed = false;
      for (const path of result.removed) {
        for (const entry of Object.values(manifest.files)) {
          changed = dropOldPath(entry, path.slice(op.data.folder.length + 1)) || changed;
        }
      }
      for (const hash of op.data.removeHashes) {
        const entry = manifest.files[hash];
        // Somebody may have uploaded it again meanwhile, which takes the mark away.
        if (!entry || !ages?.isDue(contentMark(hash, entry))) continue;
        if (allPaths(hash, entry).some(path => after.has(`${op.data.folder}/${path}`))) continue;
        manifest.purged = { ...manifest.purged, [hash]: { name: entry.originalName, at, by: deviceId } };
        delete manifest.files[hash];
        changed = true;
      }
      return changed;
    });
  }
  if (stop !== null || (token.cancelled && op.data.remove.length)) {
    throw new TransferCancelledError(
      `Cancelled: ${op.data.remove.length} of ${op.data.remove.length + result.removed.length} files not removed`);
  }
  return result;
}

/**
 * First phase of a removal: mark the entries with the time. One that changed
 * since the preview (it got a new owner, for instance) is left out.
 */
async function markEntries(
  target: CloudTarget, inventory: CloudInventory, hashes: string[], ages: MarkAges | null, removed = false,
): Promise<number> {
  let marked = 0;
  const at = new Date().toISOString();
  const { files: now } = await target.attachmentSync.manifests.update(({ files }) => {
    marked = 0;
    for (const hash of hashes) {
      const entry = files[hash];
      if (!entry || JSON.stringify(entry) !== JSON.stringify(inventory.attachments.files[hash])) continue;
      if (entry.cleanupAt && !Number.isNaN(Date.parse(entry.cleanupAt))) continue;
      entry.cleanupAt = at;
      entry.cleanupBy = target.attachmentSync.deviceId;
      if (removed && !entry.removedAt) {
        entry.removedAt = at;
        entry.removedBy = target.attachmentSync.deviceId;
      }
      marked++;
    }
    return marked > 0;
  });
  await ages?.observe(now);
  return marked;
}

function ownedAt(inventory: CloudInventory, paths: string[]): OwnedFile[] {
  const byPath = new Map(inventory.owned.map(f => [f.path, f]));
  return paths.filter(path => byPath.has(path)).map((path) => {
    const { size, etag } = byPath.get(path)!;
    return { path, size, ...(etag ? { etag } : {}) };
  });
}

/** Run a step list with its journal entry: finished, or kept there if anything is left. */
async function withJournal<T>(op: Operation, body: () => Promise<T>): Promise<T> {
  try {
    const result = await body();
    if (op.data.remove.length === 0) await OperationJournal.finish(op);
    else OperationJournal.release(op);
    return result;
  } catch (err) {
    OperationJournal.release(op);
    throw err;
  }
}

export async function executeRemoval(
  kind: "cleanup" | "delete", target: CloudTarget, plan: RemovalTargetPlan, token: CancelToken,
): Promise<RemovalResult> {
  const inventory = await takeInventory(target);
  assertUnchanged(inventory, plan.fingerprint);
  if (kind === "delete") {
    const op = await OperationJournal.begin(kind, target.key, {
      folder: inventory.folder, created: [], remove: ownedAt(inventory, plan.remove), removeHashes: [],
      lists: { attachments: inventory.attachmentsVersion, manifest: inventory.manifestVersion },
    });
    return withJournal(op, () => removeFiles(target, op, token));
  }

  const { folder, attachments: { files } } = inventory;
  const blocker = cleanupBlocker(folder, inventory.manifest, inventory.owned.filter(isLog), target.attachmentSync.deviceId);
  if (blocker) throw new Error(blocker);
  const ages = await MarkAges.open(target.key, target.provider, folder);
  await ages.observe(files);
  // The library may have changed since the preview, for instance by a sync.
  const unused = await unusedIn(target, inventory);
  const approved = plan.files.map(f => f.hash).filter(hash => unused.hashes.has(hash));
  const due = duePaths(folder, files, unused, ages);
  const paths = plan.remove.filter(path => due.has(path));
  const marked = await markEntries(target, inventory, approved, ages);
  let result: RemovalResult = { removed: [], failed: [] };
  if (paths.length) {
    const op = await OperationJournal.begin(kind, target.key, {
      folder, created: [], remove: ownedAt(inventory, paths),
      removeHashes: [...approved.filter(hash => ages.isDue(contentMark(hash, files[hash]))), ...unused.copies.map(c => c.hash)],
    });
    result = await withJournal(op, () => removeFiles(target, op, token, ages));
  }
  if (marked) result.marked = { files: marked, until: new Date(Date.now() + CLEANUP_GRACE_MS).toISOString() };
  return result;
}

// --- Push ---

export interface PushContent {
  /** Upload and verify all attachment files. Returns the names of those that failed. */
  uploadFiles(): Promise<string[]>;
  /** Time for the name of a change file: later than all others of this device. */
  fileTime(): Promise<number>;
  /** For devices that do not read snapshots. */
  events(): Promise<ChangeEvent[]>;
  snapshot(): Promise<{ data: string; deleted: string | null; meta: { timestamp: number } }>;
  /** The new manifest.json, made from the present one. */
  manifest(previous: CloudManifest | null): CloudManifest;
  deviceId: string;
}

const BATCH_SIZE = 1000;

export async function executePush(
  target: CloudTarget, content: PushContent, token: CancelToken,
  approved: { fingerprint?: string; deleteAttachments?: CloudFile[]; keepOld?: boolean } = {},
): Promise<RemovalResult> {
  const { provider } = target;
  const before = await takeInventory(target);
  if (approved.fingerprint) assertUnchanged(before, approved.fingerprint);
  const { folder } = before;
  const superseded = before.owned.filter(f => f.kind === "changelog" || f.kind === "snapshot");

  const op = await OperationJournal.begin("push", target.key, {
    folder, created: [], remove: approved.keepOld ? [] : ownedAt(before, superseded.map(f => f.path)), removeHashes: [],
  });
  let published = false;
  try {
    for (const path of [folder, `${folder}/changelog`, `${folder}/changelog/${content.deviceId}`,
      `${folder}/attachments`, `${folder}/snapshots`]) await provider.mkdir(path);

    // 1. The complete new state, next to the old one.
    const failed = await content.uploadFiles();
    if (failed.length) {
      throw new Error(
        `Push stopped: ${failed.length} file(s) could not be uploaded, so nothing in the cloud was replaced. ` +
        `They stay queued. ${failed.slice(0, 5).join("; ")}${failed.length > 5 ? "; ..." : ""}`,
      );
    }
    const create = async (path: string, data: string | ArrayBuffer) => {
      token.throwIfCancelled();
      op.data.created.push(path);
      await OperationJournal.save(op); // before the request: a crash must not leave an unknown file
      await withRetry(() => uploadVerified(provider, path, data), token);
    };
    const events = await content.events();
    for (let i = 0; i < events.length; i += BATCH_SIZE) {
      const name = `${await content.fileTime()}-${Math.random().toString(36).slice(2, 8)}`;
      await create(`${folder}/changelog/${content.deviceId}/${name}.json`, JSON.stringify(events.slice(i, i + BATCH_SIZE)));
    }
    // The main file comes last: others must never see half a snapshot.
    const { data, deleted, meta } = await content.snapshot();
    if (deleted !== null) await create(`${folder}/snapshots/${meta.timestamp}.deleted`, deleted);
    await create(`${folder}/snapshots/${meta.timestamp}.meta.json`, JSON.stringify(meta, null, 2));
    await create(`${folder}/snapshots/${meta.timestamp}.json`, data);

    // 2. Did another device write meanwhile?
    const now = await takeInventory(target);
    const known = new Set([...superseded.map(f => f.path), ...op.data.created]);
    const added = now.owned.some(f => (f.kind === "changelog" || f.kind === "snapshot") && !known.has(f.path));
    if (added || now.manifestVersion !== before.manifestVersion) throw new ConflictError(`${folder}/manifest.json`);

    // 3. The new manifest makes it the current state, in one step.
    token.throwIfCancelled();
    const manifest = { ...content.manifest(before.manifest), pushId: op.id };
    await publish(provider, `${folder}/manifest.json`, manifest, before.manifestVersion);
    published = true;

    // 4. Only now the old state goes.
    op.phase = "removing";
    if (approved.deleteAttachments?.length) {
      // Another device may be about to use them: a later cleanup removes them.
      await markEntries(target, before, approved.deleteAttachments.map(f => f.hash), null, true);
    }
    await OperationJournal.save(op);
  } catch (err) {
    OperationJournal.release(op);
    // Without a definite answer the manifest may have been written: keep everything.
    if (!published && !(err instanceof UncertainPublishError)) {
      try {
        await rollBack(target, op);
      } catch (cleanupError) {
        logError("Could not remove the unfinished push yet; it is in the journal", cleanupError);
      }
    }
    throw err;
  }
  return withJournal(op, () => removeFiles(target, op, token));
}

class UncertainPublishError extends Error {
  constructor(cause: unknown) {
    super(`The cloud did not confirm the last step (${errorMessage(cause)}). Nothing was removed; push again to finish.`);
    this.name = "UncertainPublishError";
  }
}

async function publish(
  provider: CloudProvider, path: string, manifest: CloudManifest & { pushId: string }, version: string | null,
): Promise<void> {
  try {
    await provider.writeVersioned(path, JSON.stringify(manifest, null, 2), version);
  } catch (err) {
    let current: any;
    try {
      current = JSON.parse(new TextDecoder().decode((await provider.readVersioned(path)).data));
    } catch (readError) {
      if (readError instanceof NotFoundError) throw err;
      throw new UncertainPublishError(err);
    }
    if (current?.pushId !== manifest.pushId) throw err; // definitely not ours
  }
}

/** Upload a small file of ZotCloud's own and check that all of it arrived. */
async function uploadVerified(provider: CloudProvider, path: string, data: string | ArrayBuffer): Promise<void> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  await provider.upload(path, data);
  const { size } = await provider.getFileInfo(path);
  if (size === bytes.byteLength) return;
  // A server without sizes: compare the content.
  const stored = size === 0 ? new Uint8Array(await provider.download(path)) : null;
  if (!stored || await computeHash(stored) !== await computeHash(bytes)) {
    throw new Error(`Incomplete upload: ${path}`);
  }
}

// --- Interrupted operations ---

export interface AbandonPlan {
  /** Files that only this operation created and that nothing refers to. */
  remove: string[];
  /** Files it created that stay, with the reason. */
  kept: Array<{ path: string; reason: string }>;
}

/** What undoing an unfinished push would remove from the cloud now. Changes nothing. */
export async function planAbandon(target: CloudTarget, op: Operation): Promise<AbandonPlan> {
  checkTarget(target, op);
  const plan: AbandonPlan = { remove: [], kept: [] };
  if (op.kind !== "push" || op.phase !== "uploading" || !op.data.created.length) return plan;
  const { provider } = target;
  const { folder } = op.data;
  const created = new Set(op.data.created);
  const { manifest } = await readManifest(provider, folder);
  const logs = await listLogs(provider, folder);
  // Newer versions name the logs a snapshot contains, or the snapshot before it.
  // Clocks hold numbers that look like names.
  const withoutClock = (name: string, value: unknown) => name === "vectorClock" ? undefined : value;
  let mentions = JSON.stringify(manifest, withoutClock);
  for (const { path } of logs) {
    if (path.endsWith(".meta.json") && !created.has(path)) {
      mentions += JSON.stringify(JSON.parse(new TextDecoder().decode(await provider.download(path))), withoutClock);
    }
  }
  const published = (manifest as any)?.pushId === op.id;
  const present = new Set(logs.map(f => f.path));
  for (const path of created) {
    if (!present.has(path)) continue; // never arrived
    const name = path.slice(path.lastIndexOf("/") + 1).replace(/(\.meta)?\.\w+$/, "");
    if (published) plan.kept.push({ path, reason: "the push was published and this is the present state" });
    else if (new RegExp(`(?<![-\\w])${name}(?![-\\w])`).test(mentions)) plan.kept.push({ path, reason: "other data in the cloud refers to it" });
    else plan.remove.push(path);
  }
  return plan;
}

/**
 * Forget an operation. Only files in `approved` are removed, and only while
 * planAbandon() still names them; everything else stays as it is.
 */
export async function abandonOperation(
  target: CloudTarget, op: Operation, approved: string[],
): Promise<{ removed: string[]; kept: string[] }> {
  checkTarget(target, op);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const path of approved) {
    // Asked again for each file: other devices do not wait.
    if (!(await planAbandon(target, op)).remove.includes(path)) { kept.push(path); continue; }
    await target.provider.delete(path);
    removed.push(path);
    op.data.created = op.data.created.filter(p => p !== path);
    await OperationJournal.save(op);
  }
  await OperationJournal.finish(op);
  return { removed, kept };
}

/** A push that failed takes back what it has added. The previous state is still complete. */
async function rollBack(target: CloudTarget, op: Operation): Promise<void> {
  const { kept } = await abandonOperation(target, op, (await planAbandon(target, op)).remove);
  log(kept.length ? `The unfinished push was undone, except ${kept.join(", ")}` : "The unfinished push was undone; the cloud is as it was");
}

/**
 * Finish an interrupted push: upload what is missing and publish. Nothing is
 * removed: the list in the journal is from another time, and other devices may
 * use those files by now. Removing needs a new plan, which the user approves.
 */
export async function resumePush(
  target: CloudTarget, op: Operation, content: PushContent, token: CancelToken,
): Promise<void> {
  checkTarget(target, op);
  if (op.kind !== "push") throw new Error("Only a push can be resumed");
  const { manifest } = await readManifest(target.provider, normalizeCloudFolder(target.cloudFolder));
  if ((manifest as any)?.pushId !== op.id) await executePush(target, content, token, { keepOld: true });
  // Also the attempts to resume it that were interrupted themselves.
  for (const other of [op, ...await OperationJournal.interrupted()]) {
    if (other.kind === "push" && other.connection === op.connection && other.data.folder === op.data.folder) {
      await OperationJournal.finish(other);
    }
  }
}

function checkTarget(target: CloudTarget, op: Operation): void {
  if (target.key !== op.connection || normalizeCloudFolder(target.cloudFolder) !== op.data.folder) {
    throw new Error("This operation belongs to another cloud folder");
  }
}
