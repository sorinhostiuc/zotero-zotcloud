import { breathe } from "../../utils/breathe";
import { ChangeEvent, CloudManifest, FileMetadata } from "./types";
import { EntityRef, EntityType, Fields, fromData, isSyncable, libOf, libraryIDOf, OBJECT_KEY, parseRef, refId, toData } from "./entity";
import { MANIFEST_PATH } from "./attachment-manifest";
import { salvageManifest } from "./manifest-repair";
import { transferMonitor } from "./transfer-monitor";
import { PROTOCOL } from "./cloud-plan";
import { conflictsOf, EntityState, hashValue, isGone, parseStamp, stateOf } from "./conflict-resolver";
import { Incoming, mergeIncoming, Replica, UpgradeInfo } from "./replica";
import { StateManager } from "./state-manager";
import { PendingEntity, SyncStore } from "./sync-store";
import { EncryptedDataError } from "../crypto/errors";
import { say } from "../crypto/messages";
import { CloudProvider } from "../providers/provider";
import { log, logError } from "../utils/logger";
import { ConflictError } from "../utils/errors";
import { tr } from "../utils/l10n";
import { getPref } from "../utils/prefs";
import { errorMessage, isNotFoundError, runPool } from "../utils/transfer";
import { generateUUID } from "../utils/uuid";
import { version as PLUGIN_VERSION } from "../../../package.json";

/** One cloud folder. Always passed along, never kept as "the current one". */
export interface Remote {
  key: string;
  provider: CloudProvider;
  folder: string;
}

/** Everything this device knows, ready to be uploaded. */
export interface PreparedSnapshot {
  data: string;
  deleted: string | null;
  meta: SnapshotMeta;
  /** The same as change log entries, for devices that do not read snapshots. */
  events: ChangeEvent[];
  itemCount: number;
  /** To call when others can see it. */
  published(): Promise<void>;
}

export interface CloudChanges {
  incoming: Map<string, Incoming[]>;
  /** Files to mark as applied once `incoming` is safe in the library. */
  files: string[];
  /** Files that could not be read; they stay unmarked and are tried again. */
  problems: string[];
  /** The damaged ones among them that this device has not applied before. */
  damaged: DamagedFile[];
  /** Some of them may be readable later (network), as opposed to damaged. */
  incomplete: boolean;
  /** Device -> number of its newest change that was read. */
  clock: Record<string, number>;
}

/** `mark`: to be stored as applied if the user goes on without it. */
export interface DamagedFile {
  mark: string;
  name: string;
  /** Name of the computer that wrote it, "" if unknown. */
  device: string;
}

interface LogFile {
  device: string;
  name: string;
  path: string;
}

interface SnapshotMeta {
  timestamp: number;
  deviceId: string;
  itemCount: number;
  collectionCount: number;
  schemaVersion: number;
  /** The following are absent up to 0.1.12-rc.1. */
  protocol?: number;
  vectorClock?: Record<string, number>;
  /** Log files whose content is included; they may be gone. */
  batches?: string[];
  previous?: string | null;
  hasDeleted?: boolean;
}

/** Extensions of change files. Old versions read only "json". */
type LogKind = "json" | "trash" | "group";

const EVENTS_PER_FILE = 1000; // read by 0.1.11 in one go
const PARALLEL_READS = 6;
/** A file that is still being written looks like one that was cut off. */
export const manifestRepair = { wait: 5000 };
const COMPACT_AT = 100;
const COMPACT_DAILY_AT = 20;
const TYPES = new Set(["item", "collection", "search"]);

export const isOldPeer = (device: { protocol?: number }): boolean => !((device?.protocol ?? 0) >= PROTOCOL);

const mark = (file: LogFile): string => `log/${file.device}/${file.name}`;
const snapshotMark = (name: string): string => `snapshot/${name}`;
const fileTime = (name: string): number => Number(/^(\d+)/.exec(name)?.[1]) || 0;

class DamagedFileError extends Error {}
const isDamaged = (err: unknown) => err instanceof DamagedFileError || err instanceof EncryptedDataError;

/** Reading and writing the metadata of a cloud folder. */
export class CloudLog {
  constructor(private stateManager: StateManager, private replica: Replica) {}

  private get store(): SyncStore {
    return this.replica.store;
  }

  private get me(): string {
    return this.stateManager.deviceId;
  }

  private async readJSON(remote: Remote, path: string): Promise<any> {
    const data = await remote.provider.download(path);
    await breathe();
    return this.parse(path, data);
  }

  private parse(path: string, data: ArrayBuffer): any {
    try {
      return JSON.parse(new TextDecoder().decode(data));
    } catch {
      throw new DamagedFileError(`Not a valid ZotCloud file: ${path}`);
    }
  }

  /** A folder that does not exist is empty; any other failure is a failure. */
  private async list(remote: Remote, path: string): Promise<FileMetadata[]> {
    try {
      return await remote.provider.list(path);
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  }

  // --- manifest.json ---

  /** null only when the server says that the file does not exist. */
  async readManifest(remote: Remote): Promise<CloudManifest | null> {
    let manifest: CloudManifest;
    try {
      manifest = await this.readJSON(remote, `${remote.folder}/manifest.json`);
    } catch (err) {
      if (isNotFoundError(err)) return null;
      if (err instanceof DamagedFileError) return this.repairManifest(remote, err);
      throw err;
    }
    return this.checked(manifest);
  }

  /**
   * manifest.json ends too early (G-19). Without it no computer can sync, so
   * write a complete one: the values that are whole, and the change logs for
   * the rest. Devices that are missing add themselves at their next sync and
   * count as old ones until then, which only costs a few extra files. The
   * damaged file is copied first, and replaced only if it is still the same.
   */
  private async repairManifest(remote: Remote, damage: Error): Promise<CloudManifest> {
    const path = `${remote.folder}/manifest.json`;
    const decode = (data: ArrayBuffer) => new TextDecoder().decode(data);
    const first = await remote.provider.readVersioned(path);
    if (!salvageManifest(decode(first.data))) throw damage;
    await new Promise(resolve => setTimeout(resolve, manifestRepair.wait));
    const { data, version } = await remote.provider.readVersioned(path);
    const text = decode(data);
    if (decode(first.data) !== text) throw damage; // somebody is writing it
    try {
      return this.checked(JSON.parse(text)); // repaired by another computer
    } catch { /* still damaged */ }
    const salvaged = salvageManifest(text)!;

    const copy = `${remote.folder}/manifest.damaged-${hashValue(text)}.json`;
    await remote.provider.upload(copy, data);
    if (decode(await remote.provider.download(copy)) !== text) throw new Error(`${copy} could not be written. Nothing was changed`);

    const object = (value: any) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const manifest: CloudManifest = {
      ...this.newManifest(), ...salvaged, devices: object(salvaged.devices), vectorClock: { ...object(salvaged.vectorClock) },
      lastModified: new Date().toISOString(),
    };
    for (const [id, device] of Object.entries(manifest.devices)) if (!object(device).name) delete manifest.devices[id];
    await this.countersFromLogs(remote, manifest);
    try {
      await remote.provider.writeVersioned(path, JSON.stringify(manifest, null, 2), version);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err;
      return this.checked(await this.readJSON(remote, path)); // another computer was faster
    }
    log(`${path} was incomplete and has been written again; the old content is in ${copy}`);
    transferMonitor.notice(`manifest:${remote.key}`, tr("zotcloud-notice-manifest-repaired", { connection: remote.key, file: copy }), true);
    return this.checked(manifest);
  }

  /**
   * The user asked for a new manifest.json in place of an encrypted one that
   * cannot be opened; nothing of it can be trusted. The other devices add
   * themselves. A new push number makes every device compare once with all that
   * is in the folder: a push nobody could read about may have replaced it.
   */
  async rebuildManifest(remote: Remote, version: string | null): Promise<void> {
    const manifest = this.newManifest();
    await this.countersFromLogs(remote, manifest);
    const published = await this.store.getMeta<number>(`published:${remote.key}`);
    const next = published ? this.withOwnEntry(manifest, published) : { ...manifest, lastModified: new Date().toISOString() };
    await remote.provider.writeVersioned(
      `${remote.folder}/manifest.json`, JSON.stringify({ ...next, pushId: generateUUID() }, null, 2), version);
  }

  /** The number of each device's newest change, from the files that can be read. */
  private async countersFromLogs(remote: Remote, manifest: CloudManifest): Promise<void> {
    const newest = new Map<string, LogFile>();
    for (const file of await this.logFiles(remote, manifest, true)) if (file.name.endsWith(".json")) newest.set(file.device, file);
    for (const [device, file] of newest) {
      const events = await this.readJSON(remote, file.path).catch((err) => {
        if (isDamaged(err) || isNotFoundError(err)) return [];
        throw err;
      });
      for (const event of Array.isArray(events) ? events : []) {
        manifest.vectorClock[device] = Math.max(manifest.vectorClock[device] || 0, Number(event?.vectorClock?.[device]) || 0);
      }
    }
  }

  /** manifest.json is missing, but devices have written here. */
  async hasData(remote: Remote): Promise<boolean> {
    for (const dir of ["changelog", "snapshots"]) {
      if ((await this.list(remote, `${remote.folder}/${dir}`)).length) return true;
    }
    return false;
  }

  private checked(manifest: CloudManifest): CloudManifest {
    if (!manifest?.vectorClock || typeof manifest.vectorClock !== "object") throw new Error("Invalid cloud manifest");
    manifest.devices ||= {};
    for (const [id, device] of Object.entries(manifest.devices)) {
      if (device?.name) this.replica.deviceNames[id] = String(device.name);
    }
    return manifest;
  }

  /**
   * Who else is here, for ApplyOptions. A device seen once is remembered: old
   * versions write manifest.json back from a copy that may lack it.
   */
  async peers(remote: Remote, manifest: CloudManifest): Promise<{ peers: boolean; legacyPeers: boolean }> {
    const listed = Object.entries(manifest.devices).some(([id, device]) => id !== this.me && !isOldPeer(device));
    const peers = !!await this.store.getMeta(`peers:${remote.key}`) || listed;
    if (listed) await this.store.setMeta(`peers:${remote.key}`, true);
    return { peers, legacyPeers: this.hasOldPeers(manifest) };
  }

  /** Devices that cannot merge, and learn about edits only from the change log. */
  hasOldPeers(manifest: CloudManifest): boolean {
    const ids = new Set([...Object.keys(manifest.devices), ...Object.keys(manifest.vectorClock)]);
    return [...ids].some(id => id !== this.me && isOldPeer(manifest.devices[id]));
  }

  /**
   * Update this device's entry and leave the others alone. The file is created
   * only on request and never because reading it failed.
   */
  async updateManifest(remote: Remote, options: { create?: boolean; itemCount?: number } = {}): Promise<void> {
    if (options.create) await this.prepareForOldPeers(remote);
    const path = `${remote.folder}/manifest.json`;
    const published = await this.store.getMeta<number>(`published:${remote.key}`);
    for (let attempt = 0; ; attempt++) {
      let manifest: CloudManifest | null = null;
      let version: string | null = null;
      try {
        const read = await remote.provider.readVersioned(path);
        version = read.version;
        manifest = this.checked(this.parse(path, read.data));
      } catch (err) {
        if (err instanceof DamagedFileError) {
          await this.repairManifest(remote, err);
          if (attempt < 4) continue;
        }
        if (!isNotFoundError(err)) throw err;
      }
      if (!manifest && !options.create) throw new Error(`${path} is missing`);
      const next = this.withOwnEntry(manifest, published || 0, options.itemCount);
      try {
        await remote.provider.writeVersioned(path, JSON.stringify(next, null, 2), version);
        return;
      } catch (err) {
        if (!(err instanceof ConflictError) || attempt >= 4) throw err; // else: another device was faster
      }
    }
  }

  /**
   * 0.1.11 cannot join a folder without a list of attachments, nor sync with
   * one without snapshots/, even if there is nothing to put there.
   */
  private async prepareForOldPeers(remote: Remote): Promise<void> {
    for (const dir of ["snapshots", "attachments"]) await remote.provider.mkdir(`${remote.folder}/${dir}`);
    try {
      await remote.provider.writeVersioned(`${remote.folder}/${MANIFEST_PATH}`, JSON.stringify({ files: {} }), null);
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err; // else: it is there
    }
  }

  private newManifest(): CloudManifest {
    return {
      version: "1.0",
      schemaVersion: 1,
      libraryName: "My Zotero Library",
      libraryID: Zotero.Libraries.userLibraryID || 1,
      createdAt: new Date().toISOString(),
      lastModified: "",
      devices: {},
      vectorClock: {},
      totalItems: 0,
      totalAttachments: 0,
      snapshotInterval: this.snapshotInterval(),
    };
  }

  /** The manifest with this device's present state in it; other entries stay as they are. */
  withOwnEntry(previous: CloudManifest | null, published: number, itemCount?: number): CloudManifest {
    const now = new Date().toISOString();
    const manifest: CloudManifest = previous || this.newManifest();
    manifest.devices = {
      ...manifest.devices,
      [this.me]: {
        name: this.stateManager.getDeviceName(),
        lastSeen: now,
        zoteroVersion: Zotero.version || "unknown",
        pluginVersion: PLUGIN_VERSION,
        protocol: PROTOCOL,
      },
    };
    // Only this device's number: a number for a device whose files are not
    // in this folder makes 0.1.11 look for them and fail.
    manifest.vectorClock = { ...manifest.vectorClock };
    manifest.vectorClock[this.me] = Math.max(manifest.vectorClock[this.me] || 0, published);
    if (itemCount !== undefined) manifest.totalItems = itemCount;
    manifest.lastModified = now;
    return manifest;
  }

  /**
   * Another device has replaced the whole folder with its own library ("Push").
   * What it did not know about is no longer there and has to be sent again.
   */
  async wasReplaced(remote: Remote, manifest: CloudManifest): Promise<boolean> {
    const known = await this.store.getMeta<string | null>(`push:${remote.key}`) ?? null;
    if ((manifest.pushId ?? null) !== known) return true;
    // 0.1.11 deletes the folder first and leaves no mark.
    if (manifest.devices[this.me] || !await this.store.getMeta(`published:${remote.key}`)) return false;
    if ((await this.list(remote, `${remote.folder}/changelog/${this.me}`)).length) return false;
    for (const file of await this.list(remote, `${remote.folder}/snapshots`)) {
      if (/^\d+\.json$/.test(file.name) && await this.isOwnSnapshot(remote, file.name)) return false;
    }
    return true;
  }

  async notePush(remote: Remote, manifest: CloudManifest | null): Promise<void> {
    await this.store.setMeta(`push:${remote.key}`, manifest?.pushId ?? null);
  }

  /** Another device may have overwritten the manifest without our entry. */
  async needsOwnEntry(remote: Remote, manifest: CloudManifest): Promise<boolean> {
    const published = await this.store.getMeta<number>(`published:${remote.key}`);
    const entry = manifest.devices[this.me];
    return !!published && (!entry || isOldPeer(entry) || (manifest.vectorClock[this.me] || 0) < published);
  }

  private snapshotInterval(): number {
    return getPref("snapshotInterval") || 86400;
  }

  // --- Reading ---

  private async logFiles(remote: Remote, manifest: CloudManifest, own: boolean): Promise<LogFile[]> {
    // The folders say who has written here; a manifest entry may be missing.
    const devices = new Set([...Object.keys(manifest.devices), ...Object.keys(manifest.vectorClock)]);
    for (const dir of await this.list(remote, `${remote.folder}/changelog`)) if (dir.isDirectory) devices.add(dir.name);
    const files: LogFile[] = [];
    await runPool([...devices].filter(id => (own || id !== this.me) && /^[\w-][\w.-]*$/.test(id)), PARALLEL_READS, async device => {
      for (const file of await this.list(remote, `${remote.folder}/changelog/${device}`)) {
        if (!file.isDirectory && /\.(json|trash|group)$/.test(file.name)) files.push({ device, name: file.name, path: file.path });
      }
      return true;
    });
    return files.sort((a, b) => fileTime(a.name) - fileTime(b.name) || (a.name < b.name ? -1 : 1));
  }

  private async readEvents(remote: Remote, path: string, cache: Map<string, ChangeEvent[]>): Promise<ChangeEvent[]> {
    let events = cache.get(path);
    if (!events) {
      events = await this.readJSON(remote, path);
      if (!Array.isArray(events)) throw new DamagedFileError("Not a list of changes");
      cache.set(path, events);
    }
    return events;
  }

  /**
   * Read what this device has not applied yet, or with `all` everything,
   * including what it has sent itself. `repeat` returns old changes also for
   * entities they were already applied to, for a caller that replaces them.
   */
  async read(remote: Remote, manifest: CloudManifest, all: boolean, repeat = false): Promise<CloudChanges> {
    const cache = new Map<string, ChangeEvent[]>();
    const problems: string[] = [];
    let incomplete = false;
    const damaged: DamagedFile[] = [];
    const problem = (name: string, err: unknown, fileMark: string, device = "") => {
      problems.push(`${name}: ${errorMessage(err)}`);
      // Reading a damaged file again cannot help, encrypted or not. It stays where it is.
      if (!isDamaged(err)) incomplete = true;
      else if (!applied.has(fileMark)) damaged.push({ mark: fileMark, name, device: this.replica.deviceNames[device] || "" });
    };
    const files: string[] = [];
    // After a loss of the database (see Replica.open) this device's own files are
    // news to it as well; one may be missing from the first listing.
    const own = all || !!await this.store.getMeta(`own:${remote.key}`);
    const logs = await this.logFiles(remote, manifest, own);
    const snapshots = (await this.list(remote, `${remote.folder}/snapshots`))
      .filter(f => !f.isDirectory && /^\d+\.json$/.test(f.name))
      .sort((a, b) => fileTime(b.name) - fileTime(a.name)); // newest first
    if (!all) await this.skipWhatWasAppliedBeforeUpgrade(remote, manifest, logs, snapshots, cache);
    const applied = await this.store.applied(remote.key);
    // Old changes that were applied before must not be repeated: only entities
    // that got lost here are taken from them.
    const known = new Set(all && !repeat && applied.size ? await this.store.allIds() : []);
    const repeated = (name: string, id: string) => applied.has(name) && known.has(id);
    const clock: Record<string, number> = {};
    const raise = (device: string, counter: unknown) => {
      clock[device] = Math.max(clock[device] || 0, Number(counter) || 0);
    };

    // Newest snapshot of each device.
    const baselines = new Map<string, { fields: Fields; time: number; device: string }>();
    const states = new Map<string, Incoming[]>();
    const addState = (event: ChangeEvent, device: string, clock: Record<string, number>) => {
      const id = this.idOf(event);
      const state = id && stateOf(event);
      if (!id || !state) return;
      if (!states.has(id)) states.set(id, []);
      states.get(id)!.push({ kind: "state", state, device, clock });
    };
    const owners = new Set<string>();
    for (const snapshot of snapshots) {
      const name = snapshotMark(snapshot.name);
      if (!all && applied.has(name)) continue;
      const base = snapshot.name.replace(/\.json$/, "");
      let meta: SnapshotMeta;
      try {
        meta = await this.readJSON(remote, `${remote.folder}/snapshots/${base}.meta.json`);
      } catch (err) {
        // Perhaps still being uploaded, or its device was removed by hand.
        if (!isNotFoundError(err)) problem(snapshot.name, err, name);
        else log(`Snapshot ${snapshot.name} has no owner yet, skipped`);
        continue;
      }
      const owner = String(meta?.deviceId || "");
      if (!owner) continue;
      if (owners.has(owner) || (!own && owner === this.me)) { files.push(name); continue; }
      owners.add(owner);
      const covered = !all && !!meta.batches && !!meta.previous && applied.has(snapshotMark(meta.previous)) &&
        meta.batches.every(batch => applied.has(`log/${owner}/${batch}`));
      if (covered) { files.push(name); continue; }
      try {
        const events = await this.readEvents(remote, snapshot.path, cache);
        const current = (meta.protocol ?? 0) >= PROTOCOL;
        const deleted = meta.hasDeleted
          ? await this.readEvents(remote, `${remote.folder}/snapshots/${base}.deleted`, cache) : [];
        for (const event of [...events, ...deleted]) {
          await breathe();
          if (current && event?.sync) { addState(event, owner, meta.vectorClock || {}); continue; }
          const id = this.idOf(event);
          if (id && !baselines.has(id) && !repeated(name, id)) {
            const ref = parseRef(id);
            baselines.set(id, { fields: fromData(ref.type, ref.key, event.data, true).f, time: fileTime(snapshot.name), device: owner });
          }
        }
        files.push(name);
        if (current) raise(owner, meta.vectorClock?.[owner]);
      } catch (err) {
        // Its device may just have replaced it; the new one is read next time.
        if (!isNotFoundError(err)) problem(snapshot.name, err, name, owner);
      }
    }

    // Change log.
    const old = new Map<string, ChangeEvent[]>();
    const wanted = logs.filter(file => all || !applied.has(mark(file)));
    const failed = new Set<LogFile>();
    await runPool(wanted, PARALLEL_READS, async file => {
      try {
        await this.readEvents(remote, file.path, cache);
      } catch (err) {
        failed.add(file);
        if (!isNotFoundError(err)) {
          logError(`Could not read ${file.path}`, err);
          problem(file.name, err, mark(file), file.device);
        }
      }
      return true;
    });
    // Old versions name a file by the millisecond and a random part. Their
    // counters tell the order of two files of the same millisecond.
    const first = (file: LogFile) => Number(cache.get(file.path)?.[0]?.vectorClock?.[file.device]) || 0;
    wanted.sort((a, b) => fileTime(a.name) - fileTime(b.name) || (a.device === b.device ? first(a) - first(b) : 0));
    for (const file of wanted) {
      if (failed.has(file)) continue;
      files.push(mark(file));
      for (const event of cache.get(file.path)!) {
        await breathe();
        raise(file.device, event?.vectorClock?.[file.device]);
        if (event?.sync) addState(event, file.device, event.vectorClock || {});
        else if (this.idOf(event) && !repeated(mark(file), this.idOf(event)!)) {
          if (!old.has(file.device)) old.set(file.device, []);
          old.get(file.device)!.push({ ...event, deviceId: file.device });
        }
      }
    }

    const incoming = new Map(states);
    for (const [id, baseline] of baselines) if (!incoming.has(id)) incoming.set(id, [{ kind: "baseline", ...baseline }]);
    for (const event of causalOrder([...old.values()])) {
      await breathe();
      const id = this.idOf(event)!;
      const list = incoming.get(id) || [];
      const counter = Number(event.vectorClock?.[event.deviceId]) || 0;
      // Already part of a version that came with its history.
      if (counter && list.some(item => item.kind === "state" && (item.clock[event.deviceId] || 0) >= counter)) continue;
      incoming.set(id, [...list, { kind: "event", event }]);
    }
    // Not everything up to that number has been read.
    for (const file of failed) delete clock[file.device];
    if (damaged.length) problems.push(say("zotcloud-enc-damaged-file-help"));
    return { incoming, files, problems, damaged, incomplete, clock };
  }

  /** Sync identity of an event, or null when it is not for this device. */
  private idOf(event: ChangeEvent): string | null {
    if (!event || !TYPES.has(event.entityType) || !OBJECT_KEY.pattern.test(event.entityKey)) return null;
    let lib = "u";
    if (event.groupID !== undefined) {
      if (!Number.isInteger(event.groupID)) return null;
      lib = `g${event.groupID}`;
      if (libraryIDOf(lib) === null) return null;
    } else if (event.libraryID !== 1) {
      // 0.1.11 sends its local number of a group library, which means nothing
      // here. My Library is 1 on every device.
      return null;
    }
    return refId({ lib, type: event.entityType as EntityType, key: event.entityKey });
  }

  /**
   * First sync of a folder that 0.1.11 / rc.1 was already using. It kept no
   * list of applied files, only counters, and applied files again and again.
   * Everything up to its counters is in the library (or was replaced there
   * since), so it is marked as applied without being applied once more.
   */
  private async skipWhatWasAppliedBeforeUpgrade(
    remote: Remote, manifest: CloudManifest, logs: LogFile[], snapshots: FileMetadata[], cache: Map<string, ChangeEvent[]>,
  ): Promise<void> {
    if (!await this.store.getMeta(`upgraded:${remote.key}`)) return;
    const upgrade = (await this.store.getMeta<UpgradeInfo>("upgrade"))!;
    const done: string[] = [];
    for (const device of new Set(logs.map(file => file.device))) {
      const files = logs.filter(file => file.device === device).reverse(); // newest first
      const seen = upgrade.clock[device];
      if (seen === undefined) continue;
      const newest = manifest.vectorClock[device];
      // Files before this time are older than one that was applied.
      let reached = newest !== undefined && newest <= seen ? Infinity : 0;
      for (const file of files) {
        if (fileTime(file.name) >= reached) {
          const events = await this.readEvents(remote, file.path, cache);
          if (!events.every(event => (Number(event.vectorClock?.[device]) || 0) <= seen)) continue;
          reached = fileTime(file.name);
        } else if (!reached) continue;
        done.push(mark(file));
      }
    }
    for (const snapshot of snapshots) {
      const meta = await this.readJSON(remote, `${remote.folder}/snapshots/${snapshot.name.replace(/\.json$/, ".meta.json")}`)
        .catch(err => { if (isNotFoundError(err)) return null; throw err; });
      if (meta && fileTime(snapshot.name) <= (upgrade.snapshots[meta.deviceId] || 0)) done.push(snapshotMark(snapshot.name));
    }
    const unsent = new Set(await this.replica.subcollectionIds());
    if (upgrade.unknownBase.length || unsent.size) {
      const everything = await this.logFiles(remote, manifest, true);
      const wanted = new Set(upgrade.unknownBase);
      const states = await this.store.getMany(upgrade.unknownBase);
      const found = new Map<string, { time: number; fields: Fields }>();
      const consider = (event: ChangeEvent, time: number) => {
        const id = this.idOf(event);
        if (id) unsent.delete(id);
        if (!id || !wanted.has(id) || event.type === "delete") return;
        if (time >= (states.get(id)?.v[this.me] ?? 0) || time <= (found.get(id)?.time ?? -1)) return;
        const ref = parseRef(id);
        found.set(id, { time, fields: fromData(ref.type, ref.key, event.data, !event.sync).f });
      };
      for (const file of everything) for (const event of await this.readEvents(remote, file.path, cache)) consider(event, event.timestamp);
      for (const snapshot of snapshots) {
        for (const event of await this.readEvents(remote, snapshot.path, cache)) consider(event, fileTime(snapshot.name));
      }
      await this.replica.setUnknownBases(new Map([...found].map(([id, { fields }]) => [id, fields])));
      await this.store.setMeta("upgrade", { ...upgrade, unknownBase: upgrade.unknownBase.filter(id => !found.has(id)) });
      for (const id of unsent) this.store.enqueue(id, [remote.key]);
      await this.store.flush();
    }
    await this.store.markApplied(remote.key, done);
    await this.store.setMeta(`upgraded:${remote.key}`, false);
    log(`${remote.key}: ${done.length} files had been applied before the upgrade`);
  }

  // --- Writing ---

  private toEvent(id: string, state: EntityState, clock: Record<string, number>, type?: "add" | "delete"): ChangeEvent {
    const ref: EntityRef = parseRef(id);
    const { f, s, v, x, o, c } = state;
    const stamps = new Set(Object.values(s));
    const newest = Math.max(...[...stamps].map(stamp => parseStamp(stamp).seq));
    return {
      id: generateUUID(),
      deviceId: this.me,
      timestamp: newest || Date.now(),
      vectorClock: clock,
      type: type || (isGone(state) ? "delete" : stamps.size === 1 && !stamps.has("=") ? "add" : "modify"),
      entityType: ref.type,
      entityKey: ref.key,
      libraryID: ref.lib === "u" ? 1 : libraryIDOf(ref.lib) || 0,
      data: toData(ref.type, f),
      ...(ref.lib === "u" ? {} : { groupID: Number(ref.lib.slice(1)) }),
      sync: { s, v, ...(x ? { x } : {}), ...(o ? { o } : {}), ...(c ? { c } : {}) },
    };
  }

  /** File names grow even when the clock is set back; 0.1.11 relies on it. */
  async nextFileTime(remote: Remote): Promise<number> {
    const time = Math.max(Date.now(), (await this.store.getMeta<number>(`lastBatch:${remote.key}`) || 0) + 1);
    await this.store.setMeta(`lastBatch:${remote.key}`, time);
    return time;
  }

  /** `gone`: below an erased item, where old versions cannot have anything. */
  private async kindOf(id: string, state: EntityState): Promise<{ kind: LogKind; gone?: boolean }> {
    if (!id.startsWith("u/")) return { kind: "group" };
    if (isGone(state)) return { kind: "json" };
    // While a deletion is disputed, old versions keep the item.
    const inTrash = (s: EntityState) => !!s.f.deleted && !conflictsOf(s)?.deleted;
    let kind: LogKind = inTrash(state) ? "trash" : "json";
    let parentKey = parseRef(id).type === "item" && state.f.parentKey;
    for (let depth = 0; parentKey && depth < 20; depth++) {
      const parent = await this.store.get(`u/item/${parentKey}`);
      if (parent && isGone(parent)) return { kind: "json", gone: true };
      if (!parent || inTrash(parent)) kind = "trash";
      parentKey = parent?.f.parentKey;
    }
    return { kind };
  }

  /** Send every change this connection has not received. */
  async publish(remote: Remote, options: { create?: boolean } = {}): Promise<number> {
    // The number comes first: every edit with a lower one is in this list.
    const counter = this.stateManager.nextSeq();
    const clock = { ...this.stateManager.getClock(), [this.me]: counter };
    const pending = await this.store.pending(remote.key);
    if (!pending.length) return 0;
    const skipped = pending.filter(({ id, state }) => !isSyncable(parseRef(id).type, state.f));
    if (skipped.length) await this.store.published(remote.key, skipped);
    const wanted = pending.filter(entry => !skipped.includes(entry));
    if (!wanted.length) return 0;

    const dir = `${remote.folder}/changelog/${this.me}`;
    await remote.provider.mkdir(dir);
    let sent = 0;
    // 0.1.11 stops for good at a change for a library or a parent item it does
    // not have, and takes an item in the Trash for a live one. Such changes go
    // into files it does not open.
    const kinds: Record<LogKind, PendingEntity[]> = { json: [], trash: [], group: [] };
    const gone = new Set<string>();
    for (const entry of wanted) {
      const target = await this.kindOf(entry.id, entry.state);
      kinds[target.kind].push(entry);
      if (target.gone) gone.add(entry.id);
    }
    for (const [extension, entries] of Object.entries(kinds)) {
      for (let i = 0; i < entries.length; i += EVENTS_PER_FILE) {
        const part = entries.slice(i, i + EVENTS_PER_FILE);
        const events: ChangeEvent[] = [];
        for (const { id, state } of part) {
          await breathe();
          events.push(this.toEvent(id, state, clock, gone.has(id) ? "delete" : undefined));
        }
        const name = `${await this.nextFileTime(remote)}-${Math.random().toString(36).slice(2, 8)}.${extension}`;
        await remote.provider.upload(`${dir}/${name}`, JSON.stringify(events));
        await this.store.published(remote.key, part);
        if (await this.store.getMeta(`own:${remote.key}`)) {
          await this.store.markApplied(remote.key, [mark({ device: this.me, name, path: "" })]);
        }
        sent += part.length;
        log(`Published ${name} (${part.length} changes)`);
      }
    }
    await this.store.setMeta(`published:${remote.key}`, counter);
    const files = (await this.store.getMeta<number>(`files:${remote.key}`) || 0) + 1;
    await this.store.setMeta(`files:${remote.key}`, files);
    await this.updateManifest(remote, options);
    return sent;
  }

  /** Replace this device's own log by a snapshot when it has grown. */
  async compactIfNeeded(remote: Remote, manifest: CloudManifest): Promise<void> {
    const files = await this.store.getMeta<number>(`files:${remote.key}`) || 0;
    // 0.1.11 takes only missing items from a snapshot, so it needs every log file.
    if (files < COMPACT_DAILY_AT || await this.oldPeersPresent(remote, manifest)) return;
    const last = await this.store.getMeta<number>(`snapshot:${remote.key}`) || 0;
    if (files < COMPACT_AT && Date.now() - last < this.snapshotInterval() * 1000) return;
    try {
      await this.createSnapshot(remote);
    } catch (err) {
      logError("Could not compact the change log, will try again", err);
    }
  }

  /** The whole library with its versions. Uploads nothing. */
  async prepareSnapshot(remote: Remote): Promise<PreparedSnapshot & { ownLogs: FileMetadata[]; older: FileMetadata[] }> {
    const pending = await this.store.pending(remote.key);
    const counter = this.stateManager.nextSeq();
    const clock = { ...this.stateManager.getClock(), [this.me]: counter };
    const states = await this.store.getMany(await this.store.allIds());
    const ownLogs = (await this.list(remote, `${remote.folder}/changelog/${this.me}`))
      .filter(file => !file.isDirectory && /\.(json|trash)$/.test(file.name));
    const older: FileMetadata[] = [];
    for (const file of await this.list(remote, `${remote.folder}/snapshots`)) {
      if (!file.isDirectory && /^\d+\.json$/.test(file.name) && await this.isOwnSnapshot(remote, file.name)) older.push(file);
    }
    older.sort((a, b) => fileTime(b.name) - fileTime(a.name));

    // 0.1.11 creates everything listed in the main file, and fails on children
    // whose parent is missing, so the Trash goes into a file of its own.
    const isLive = (id: string, depth = 0): boolean => {
      const state = states.get(id);
      if (!state || state.f.deleted || depth > 20 || !isSyncable(parseRef(id).type, state.f)) return false;
      if (parseRef(id).type !== "item") return !!state.f.name;
      return !!state.f.itemType && (!state.f.parentKey || isLive(`u/item/${state.f.parentKey}`, depth + 1));
    };
    const live: string[] = [], rest: string[] = [], events: ChangeEvent[] = [];
    let itemCount = 0, collectionCount = 0;
    for (const [id, state] of states) {
      const { lib, type } = parseRef(id);
      if (lib !== "u" || !isSyncable(type, state.f)) continue;
      const visible = isLive(id);
      if (visible && type === "item") itemCount++;
      if (visible && type === "collection") collectionCount++;
      const event = this.toEvent(id, state, clock, visible ? "add" : undefined);
      if (visible || event.type === "delete") events.push(event); // see kindOf()
      (visible ? live : rest).push(JSON.stringify(event));
      await breathe();
    }

    const time = await this.nextFileTime(remote);
    const meta: SnapshotMeta = {
      timestamp: time, deviceId: this.me, itemCount, collectionCount, schemaVersion: 1,
      protocol: PROTOCOL, vectorClock: clock, batches: ownLogs.map(file => file.name),
      previous: older[0]?.name || null, hasDeleted: rest.length > 0,
    };
    return {
      data: `[${live.join(",")}]`, deleted: rest.length ? `[${rest.join(",")}]` : null, meta, events, ownLogs, older,
      itemCount: itemCount + collectionCount,
      published: async () => {
        await this.store.markApplied(remote.key, [snapshotMark(`${time}.json`)]);
        await this.store.setMeta(`published:${remote.key}`, counter);
        await this.store.setMeta(`snapshot:${remote.key}`, time);
        await this.store.setMeta(`files:${remote.key}`, 0);
        const current = await this.readManifest(remote);
        // 0.1.11 does not read snapshots while syncing: for it, changes stay queued.
        if (current && await this.oldPeersPresent(remote, current)) return;
        await this.store.published(remote.key, pending.filter(({ id }) => id.startsWith("u/")));
      },
    };
  }

  /**
   * Upload a snapshot, then remove this device's own older files, which it
   * replaces. Never touches files of other devices.
   */
  async createSnapshot(remote: Remote): Promise<number> {
    const { data, deleted, meta, ownLogs, older, itemCount, published } = await this.prepareSnapshot(remote);
    const base = `${remote.folder}/snapshots/${meta.timestamp}`;
    // The file others look for comes last, so they never see half a snapshot.
    if (deleted !== null) await remote.provider.upload(`${base}.deleted`, deleted);
    await remote.provider.upload(`${base}.meta.json`, JSON.stringify(meta));
    await remote.provider.upload(`${base}.json`, data);
    await published();
    log(`Snapshot ${meta.timestamp}: ${meta.itemCount} items, ${meta.collectionCount} collections`);

    const current = await this.readManifest(remote);
    const keepLog = !!current && await this.oldPeersPresent(remote, current);
    const remove = async (path: string) => {
      try {
        await remote.provider.delete(path);
      } catch (err) {
        if (!isNotFoundError(err)) logError(`Could not remove the replaced file ${path}`, err);
      }
    };
    if (!keepLog) for (const file of ownLogs) await remove(file.path);
    for (const file of older) {
      await remove(file.path);
      for (const extension of ["meta.json", "deleted"]) await remove(file.path.replace(/json$/, extension));
    }
    return itemCount;
  }

  /** Also finds devices whose manifest entry another old device has erased. */
  async oldPeersPresent(remote: Remote, manifest: CloudManifest): Promise<boolean> {
    if (this.hasOldPeers(manifest)) return true;
    return (await this.list(remote, `${remote.folder}/changelog`))
      .some(dir => dir.isDirectory && dir.name !== this.me && isOldPeer(manifest.devices[dir.name]));
  }

  private async isOwnSnapshot(remote: Remote, name: string): Promise<boolean> {
    try {
      const meta = await this.readJSON(remote, `${remote.folder}/snapshots/${name.replace(/\.json$/, ".meta.json")}`);
      return meta?.deviceId === this.me;
    } catch {
      return false; // unknown owner: leave it alone
    }
  }
}

/**
 * Order edits of old devices so that each comes after the ones its device had
 * seen. The order inside a device's log is kept, whatever its clock said.
 */
function* causalOrder(logs: ChangeEvent[][]): Generator<ChangeEvent> {
  const next = logs.map(() => 0);
  const counter = (event: ChangeEvent) => Number(event.vectorClock?.[event.deviceId]) || 0;
  for (;;) {
    const heads = logs.map((events, i) => events[next[i]]);
    let best = -1;
    for (const strict of [true, false]) {
      heads.forEach((head, i) => {
        if (!head) return;
        const waits = strict && heads.some((other, j) => j !== i && other &&
          counter(other) > 0 && (Number(head.vectorClock?.[other.deviceId]) || 0) >= counter(other));
        if (!waits && (best < 0 || head.timestamp < heads[best]!.timestamp)) best = i;
      });
      if (best >= 0) break;
    }
    if (best < 0) return;
    yield heads[best]!;
    next[best]++;
  }
}
