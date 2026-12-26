import { CloudProvider } from "../providers/provider";
import { computeHash } from "../crypto/hashing";
import { ConflictError, NotFoundError } from "../utils/errors";
import { log, logError } from "../utils/logger";
import { normalizeCloudFolder, safeRelative } from "../utils/remote-path";
import { errorMessage, withRetry } from "../utils/transfer";
import { AttachmentSync } from "./attachment-sync";
import {
  AttachmentManifest, companionPath, currentVersions, entryPath, ManifestEntry, MANIFEST_PATH, olderVersions, ownersOf,
} from "./attachment-manifest";
import { FileState } from "./file-state";
import { Operation, OperationJournal, OwnedFile } from "./operation-journal";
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
  fingerprint: string;
}

export interface CloudFile {
  hash: string;
  name: string;
  size: number;
  path: string;
  reason: "not-on-this-computer" | "item-removed" | "old-version";
  removedAt?: string;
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
      listed.set(`${folder}/${entryPath(hash, entry)}`, "attachment");
      if (entry.movingTo && safeRelative(entry.movingTo).startsWith("attachments/")) {
        listed.set(`${folder}/${entry.movingTo}`, "attachment");
      }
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

  let manifest: CloudManifest | null = null;
  let manifestVersion: string | null = null;
  if (hasManifest) {
    const { data, version } = await provider.readVersioned(`${folder}/manifest.json`);
    manifestVersion = version;
    try {
      manifest = JSON.parse(new TextDecoder().decode(data));
    } catch {
      throw new Error("manifest.json in the cloud is damaged");
    }
    if (!manifest || typeof manifest !== "object") throw new Error("manifest.json in the cloud is damaged");
  }

  // The time is left out: some servers do not report one.
  const facts = owned.map(f => `${f.path}|${f.size}|${f.etag || ""}`).sort();
  const fingerprint = await computeHash(new TextEncoder().encode(
    JSON.stringify([facts, attachmentsVersion, manifestVersion]),
  ));
  return { folder, owned, foreign: foreign.sort(), attachments, manifest, manifestVersion, fingerprint };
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
  /** Every path that will be removed. */
  remove: string[];
  /** Files in the folder that are not ZotCloud's and stay. */
  foreign: string[];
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

/** Titles of the items the cloud has and this library has not, not even in the Trash. */
async function itemsOnlyInCloud(target: CloudTarget, inventory: CloudInventory): Promise<string[]> {
  const last = new Map<string, ChangeEvent>();
  const time = (path: string) => parseInt(path.slice(path.lastIndexOf("/") + 1), 10) || 0;
  const sources = inventory.owned
    .filter(f => (f.kind === "changelog" || f.kind === "snapshot") && !f.path.endsWith(".meta.json"))
    .sort((a, b) => time(a.path) - time(b.path));
  for (const file of sources) {
    const data = await target.provider.download(file.path);
    const events: ChangeEvent[] = JSON.parse(new TextDecoder().decode(data));
    for (const event of events) if (event.entityType === "item" && event.groupID === undefined) last.set(event.entityKey, event);
  }
  return Array.from(last.values())
    .filter(event => event.type !== "delete" && !itemHere(event.entityKey))
    .map(event => String(event.data?.fields?.title || event.data?.filename || event.entityKey));
}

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
      itemsOnlyInCloud: await itemsOnlyInCloud(target, inventory),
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
function pathsOf(inventory: CloudInventory, hashes: Set<string>): string[] {
  const { files } = inventory.attachments;
  const needed = new Set<string>();
  const paths = new Set<string>();
  for (const hash of listable(files)) {
    const entry = files[hash];
    const own = [entryPath(hash, entry), ...(entry.movingTo ? [entry.movingTo] : []),
      ...Object.values(entry.companions || {}).flat().map(c => companionPath(c.hash))];
    for (const path of own) (hashes.has(hash) ? paths : needed).add(`${inventory.folder}/${path}`);
  }
  const present = new Set(inventory.owned.map(f => f.path));
  return Array.from(paths).filter(path => !needed.has(path) && present.has(path));
}

/** Files of items erased from the library, and versions that were replaced. */
export async function planCleanupTarget(target: CloudTarget): Promise<RemovalTargetPlan> {
  const inventory = await takeInventory(target);
  const { files } = inventory.attachments;
  const current = currentVersions(files);
  const inConflict = new Set((await FileState.conflicts()).flatMap(c => [c.localHash, c.remoteHash]));
  const hashes = listable(files).filter((hash) => {
    if (inConflict.has(hash)) return false;
    const reason = reasonFor(files, hash, current);
    // An item in the Trash can still be restored.
    if (reason === "item-removed") return !ownersOf(files[hash]).some(key => itemHere(key));
    return reason === "old-version";
  });
  return {
    key: target.key,
    folder: inventory.folder,
    fingerprint: inventory.fingerprint,
    files: hashes.map(hash => describe(inventory.folder, hash, files[hash], reasonFor(files, hash, current))),
    remove: pathsOf(inventory, new Set(hashes)),
    foreign: inventory.foreign,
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
}

/**
 * Remove op.data.remove. Every file is compared with the listing the user
 * approved right before; one that changed is kept. What fails stays in the
 * journal, so that it can be resumed.
 */
async function removeFiles(target: CloudTarget, op: Operation, token: CancelToken): Promise<RemovalResult> {
  const result: RemovalResult = { removed: [], failed: [] };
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
      await withRetry(() => target.provider.delete(file.path), token);
      result.removed.push(file.path);
    } catch (err) {
      remaining.push(file);
      if (err instanceof TransferCancelledError) stop = err;
      else result.failed.push({ path: file.path, error: errorMessage(err) });
    }
    // So that a crash here does not make resuming repeat what is done.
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
  if (op.data.removeHashes.length && op.kind !== "delete") {
    const deviceId = target.attachmentSync.deviceId;
    const at = new Date().toISOString();
    await target.attachmentSync.manifests.update((manifest) => {
      let changed = false;
      for (const hash of op.data.removeHashes) {
        const entry = manifest.files[hash];
        if (!entry || after.has(`${op.data.folder}/${entryPath(hash, entry)}`)) continue;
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
 * Mark entries as removed before their files go. An entry that changed since
 * the preview (it got a new owner, for instance) is left out, with its files.
 */
async function claimEntries(target: CloudTarget, inventory: CloudInventory, hashes: string[]): Promise<Set<string>> {
  let claimed = new Set<string>();
  const at = new Date().toISOString();
  await target.attachmentSync.manifests.update(({ files }) => {
    claimed = new Set();
    let changed = false;
    for (const hash of hashes) {
      const entry = files[hash];
      if (!entry || JSON.stringify(entry) !== JSON.stringify(inventory.attachments.files[hash])) continue;
      claimed.add(hash);
      if (entry.removedAt) continue;
      entry.removedAt = at;
      entry.removedBy = target.attachmentSync.deviceId;
      changed = true;
    }
    return changed;
  });
  return claimed;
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
  let paths = plan.remove;
  let hashes: string[] = [];
  if (kind === "cleanup") {
    const claimed = await claimEntries(target, inventory, plan.files.map(f => f.hash));
    hashes = Array.from(claimed);
    const allowed = new Set(pathsOf(inventory, claimed));
    paths = plan.remove.filter(path => allowed.has(path));
  }
  const op = await OperationJournal.begin(kind, target.key, {
    folder: inventory.folder, created: [], remove: ownedAt(inventory, paths), removeHashes: hashes,
  });
  return withJournal(op, () => removeFiles(target, op, token));
}

// --- Push ---

export interface PushContent {
  /** Upload and verify all attachment files. Returns the names of those that failed. */
  uploadFiles(): Promise<string[]>;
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
  approved: { fingerprint?: string; deleteAttachments?: CloudFile[] } = {},
): Promise<RemovalResult> {
  const { provider } = target;
  const before = await takeInventory(target);
  if (approved.fingerprint) assertUnchanged(before, approved.fingerprint);
  const { folder } = before;
  const superseded = before.owned.filter(f => f.kind === "changelog" || f.kind === "snapshot");

  const op = await OperationJournal.begin("push", target.key, {
    folder, created: [], remove: ownedAt(before, superseded.map(f => f.path)), removeHashes: [],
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
      const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
      const claimed = await claimEntries(target, before, approved.deleteAttachments.map(f => f.hash));
      op.data.removeHashes = Array.from(claimed);
      op.data.remove.push(...ownedAt(before, pathsOf(before, claimed)));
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

/** Remove what an unfinished push has added. The previous state is still complete. */
async function rollBack(target: CloudTarget, op: Operation): Promise<void> {
  for (const path of op.data.created.slice()) {
    await target.provider.delete(path); // also fine if it never arrived
    op.data.created = op.data.created.filter(p => p !== path);
    await OperationJournal.save(op);
  }
  await OperationJournal.finish(op);
  log("The unfinished push was undone; the cloud is as it was");
}

// --- Interrupted operations ---

async function wasPublished(target: CloudTarget, op: Operation): Promise<boolean> {
  return ((await takeInventory(target)).manifest as any)?.pushId === op.id;
}

/**
 * Leave the cloud complete and forget the operation: an unpublished push is
 * undone; files that were still to be removed stay.
 */
export async function abandonOperation(target: CloudTarget, op: Operation): Promise<void> {
  checkTarget(target, op);
  if (op.phase === "uploading" && !await wasPublished(target, op)) await rollBack(target, op);
  else await OperationJournal.finish(op);
}

/**
 * Finish removing what the user had approved. Returns null for a push that had
 * not reached that point: it was undone and has to start again.
 */
export async function resumeOperation(
  target: CloudTarget, op: Operation, token: CancelToken,
): Promise<RemovalResult | null> {
  checkTarget(target, op);
  if (op.phase === "uploading") {
    if (!await wasPublished(target, op)) {
      await rollBack(target, op);
      return null;
    }
    op.phase = "removing";
  }
  OperationJournal.claim(op);
  return withJournal(op, () => removeFiles(target, op, token));
}

function checkTarget(target: CloudTarget, op: Operation): void {
  if (target.key !== op.connection || normalizeCloudFolder(target.cloudFolder) !== op.data.folder) {
    throw new Error("This operation belongs to another cloud folder");
  }
}
