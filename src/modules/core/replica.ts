import { breathe } from "../../utils/breathe";
import { ChangeEvent, ConflictChoice, ConflictField, ConflictRecord, ConflictSide } from "./types";
import {
  createObject, EntityRef, EntityType, Fields, findObject, fromData, isEmpty, isInternal, isSyncable, libOf,
  libraryIDOf, OBJECT_KEY, identityOf, parseRef, readObject, readWritten, refId, sameValue, writeObject,
} from "./entity";
import {
  alignGroupCopies, BASELINE, baselineState, conflictsOf, decide, edit, EntityState, hasOurEdits, isGone, isUntouched, localChanges, markEditedSince, merge, mergeLegacy, newState,
  oursGone, ownerOf, parseStamp, replacedBaselines, sharedForm, stampFor, withLibrary,
} from "./conflict-resolver";
import { ChangeLog } from "./change-log";
import { loadLibraries, loadLibrary, titleOf } from "./library-data";
import { PendingDownloads } from "./pending-downloads";
import { StateManager } from "./state-manager";
import { SyncStore } from "./sync-store";
import { transferMonitor } from "./transfer-monitor";
import { log, logError } from "../utils/logger";
import { tr } from "../utils/l10n";
import { getPref } from "../utils/prefs";
import { errorMessage } from "../utils/transfer";
import { generateUUID } from "../utils/uuid";

/** One version of an entity read from the cloud. */
export type Incoming =
  /** From a device that sends versions. `clock`: what it had seen of others. */
  | { kind: "state"; state: EntityState; device: string; clock: Record<string, number> }
  /** A change by 0.1.11 / 0.1.12-rc.1. */
  | { kind: "event"; event: ChangeEvent }
  /** From a snapshot of such a version: no history, only fills gaps. */
  | { kind: "baseline"; fields: Fields; time: number; device: string };

export interface ApplyOptions {
  /** 0.1.11 devices use this folder and need merged results sent to them. */
  legacyPeers?: boolean;
  /** Devices with versions use this folder too. */
  peers?: boolean;
  /** Pull Cloud -> Local: the cloud decides, local versions are archived. */
  cloudWins?: boolean;
  /** First contact with this folder: nobody has seen this library before. */
  joining?: boolean;
  /** The local sync state was lost, see markEditedSince(). */
  rebuild?: boolean;
  /** Create again what the library lacks, unless it was deleted. */
  restore?: boolean;
}

export interface ApplyReport {
  applied: number;
  failed: string[];
}

/** What an older version had already done, noted at the first start. */
export interface UpgradeInfo {
  clock: Record<string, number>;
  snapshots: Record<string, number>;
  /** Unsent edits whose previous version is unknown on this device. */
  unknownBase: string[];
}

/** An object that cannot be read although its library is loaded (G-21). */
interface Unread {
  name: string;
  /** Edited here since, so its first version is not one everybody has. */
  edited?: boolean;
  /** What arrived for it meanwhile, oldest first. */
  held: Array<{ conn: string | null; options: ApplyOptions; incoming: Incoming[] }>;
}

const subcollections = (collection: any): any[] =>
  collection.getDescendents(false, "collection", true).map((d: any) => Zotero.Collections.get(d.id)).filter(Boolean);

const SAVE = { skipNotifier: true, skipDateModifiedUpdate: true, skipSelect: true };
const BATCH = 100;

/**
 * Merge versions that arrived together, without looking at this device.
 *
 * `replaced` collects values edited with a newer version that an old device
 * has replaced: 0.1.11 sends whole items, and claims to have seen edits it
 * skipped, so it may not even have shown them.
 */
export function mergeIncoming(
  state: EntityState | undefined, incoming: Incoming[], ref: EntityRef, device: string, joining = false, replaced: Fields = {},
): EntityState | undefined {
  let baseline: { time: number; device: string } | null = null;
  for (const item of incoming) {
    if (item.kind === "baseline") {
      if (state && !joining) continue;
      state = state ? merge(state, baselineState(item.fields)) : baselineState(item.fields);
      baseline = item;
    } else if (item.kind === "state") {
      if (!state) state = item.state;
      else if (ref.lib !== "u" && device) state = merge(...alignGroupCopies(state, item.state, replaced));
      else state = merge(state, item.state);
    }
    else {
      // The snapshot already contains older edits. A deletion it does not know
      // about still counts if nothing happened to the item afterwards.
      if (baseline && item.event.timestamp <= baseline.time && !(item.event.type === "delete" &&
          item.event.deviceId !== baseline.device && item === incoming[incoming.length - 1])) continue;
      const before: EntityState | undefined = state;
      state = mergeLegacy(state, item.event, fromData(ref.type, ref.key, item.event.data, true), device, joining);
      if (before) Object.assign(replaced, oursGone(before, state));
    }
  }
  return state;
}

/** Kept outside zotcloud.sqlite, to notice when that file is gone. */
const STORE_PREF = "extensions.zotcloud.storeCreated";

/**
 * This device's copy of the synced library: turns local edits into versions,
 * brings remote versions into Zotero, and keeps conflicts.
 *
 * Everything that reads a library object and then writes it or its state runs
 * in `exclusive`, one entity at a time, so the user can go on working while
 * remote data is applied. Library first, state second: after a crash in
 * between, the same event is simply merged again.
 */
export class Replica {
  store!: SyncStore;
  /** Connections that must receive local edits, also while signed out. */
  readonly targets = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private opening: Promise<void> | null = null;
  private ready = false;
  /** This start is the first one after an upgrade. */
  private upgraded = false;
  private conflictsChanged = true;
  /** A reported edit could not be recorded; Zotero's own dates tell which. */
  private missed = false;
  /** Erased objects that could not be recorded. Nothing else tells of them. */
  private unrecorded = new Set<string>();
  /** Left out of syncing until they can be read again. Also in the store. */
  private unread = new Map<string, Unread>();
  private unreadShown = "";

  constructor(private stateManager: StateManager) {}

  /** Open the store; on the first start after an upgrade, set it up. */
  init(): Promise<void> {
    if (!this.opening) {
      this.opening = this.open().then(() => {
        this.ready = true;
        transferMonitor.clearNotice("library");
      });
      this.opening.catch((err) => {
        this.opening = null; // try again next time
        transferMonitor.notice("library", tr("zotcloud-notice-library", { error: errorMessage(err) }));
      });
    }
    return this.opening;
  }

  /** Save everything; the database itself is closed by the engine. */
  async close(): Promise<void> {
    if (!this.opening) return;
    await this.opening.catch(() => {});
    await this.exclusive(async () => { await this.store?.flush(); });
  }

  /** Wait until edits already reported by Zotero have been recorded. */
  async settled(): Promise<void> {
    await this.exclusive(async () => {
      if (this.missed || this.unrecorded.size) await this.captureMissed();
      if (this.unread.size) await this.retryUnread();
    });
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const run = this.queue.then(action);
    this.queue = run.catch(() => {});
    return run;
  }

  private get me(): string {
    return this.stateManager.deviceId;
  }

  // --- First start after an upgrade ---

  private async open(): Promise<void> {
    this.store = await SyncStore.open();
    this.unread = new Map(await this.store.getMeta<Array<[string, Unread]>>("unread") || []);
    this.showUnread();
    await this.countConflicts();
    const newest = await ChangeLog.newestTimestamp();
    const seeded = await this.store.getMeta<number>("seeded");
    if (seeded === undefined) {
      if (Zotero.Prefs.get(STORE_PREF)) {
        // Not a first start: the database was deleted or damaged. Nobody knows
        // any more what is unsent, so no connection counts as joined and the
        // next sync compares the library with the whole cloud.
        log("zotcloud.sqlite is missing, comparing everything with the cloud");
        for (const conn of this.targets) {
          await this.store.setMeta(`rebuild:${conn}`, true);
          await this.store.setMeta(`own:${conn}`, true);
        }
        if (this.targets.size) transferMonitor.notice("rebuilt", tr("zotcloud-notice-rebuilt"), true);
      } else if (this.targets.size) {
        const interrupted = await this.store.getMeta<number>("firstStart");
        if (interrupted === undefined) await this.store.setMeta("firstStart", Date.now());
        await this.upgrade();
        // An earlier attempt failed. What was edited since is in the library, but not in the old log.
        if (interrupted !== undefined) await this.captureSince(interrupted, true);
      }
      await this.store.setMeta("seeded", newest);
    } else if (newest > seeded) {
      // An older version ran in between and logged edits only in its own table.
      log("An older version was used meanwhile, comparing the library");
      await this.scanLibrary();
      await this.store.setMeta("seeded", newest);
    }
    await this.captureMissed();
    Zotero.Prefs.set(STORE_PREF, true);
  }

  /**
   * Edits Zotero saved while nobody was listening: ZotCloud was disabled, or
   * the computer went off just then. Zotero keeps the time of every change.
   */
  private async captureMissed(): Promise<void> {
    const now = Date.now();
    const since = await this.store.getMeta<number>("checked");
    if (since && this.targets.size) await this.captureSince(since - 60000);
    const erased = new Set([...this.unrecorded, ...await this.store.getMeta<string[]>("unrecorded") || []]);
    if (erased.size) {
      await this.captureNow([...erased].map(parseRef), this.erased);
      await this.store.setMeta("unrecorded", []);
      for (const id of erased) this.unrecorded.delete(id);
    }
    this.missed = false;
    await this.store.setMeta("checked", now);
  }

  private async captureSince(time: number, early = false): Promise<void> {
    const from = new Date(time).toISOString().slice(0, 19).replace("T", " ");
    for (const [type, table, column] of [["collection", "collections", "collectionID"], ["item", "items", "itemID"]] as const) {
      const rows = await Zotero.DB.queryAsync(`SELECT ${column} AS id FROM ${table} WHERE clientDateModified >= ?`, [from]) || [];
      // Subcollections go to the Trash with their parent, but keep their date.
      if (type === "collection" && !early) rows.push(...await Zotero.DB.queryAsync("SELECT collectionID AS id FROM deletedCollections") || []);
      const ids = [...new Set<number>(rows.map((row: any) => Number(row.id)))];
      for (let i = 0; i < ids.length; i += BATCH) {
        await this.captureNow(this.refsOf(type, ids.slice(i, i + BATCH)), this.changed, early);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
  }

  /**
   * The profile was synced by 0.1.11 / rc.1. The library as it is now becomes
   * the starting point: nothing is downloaded again, uploaded or changed.
   * The old change log tells which values this device edited itself, and which
   * edits are still unsent.
   */
  private async upgrade(): Promise<void> {
    log("Setting up versions for the existing library");
    this.upgraded = true;
    this.unread.clear(); // of an attempt that did not get to the end
    const rows = await ChangeLog.all();
    this.stateManager.raiseSeq(rows.reduce((max, row) => Math.max(max, row.timestamp), 0));
    const byEntity = new Map<string, ChangeEvent[]>();
    for (const row of rows) {
      const lib = libOf(row.libraryID);
      if (!lib || !["item", "collection"].includes(row.entityType) || !OBJECT_KEY.pattern.test(row.entityKey)) continue;
      const id = refId({ lib, type: row.entityType as EntityType, key: row.entityKey });
      if (!byEntity.has(id)) byEntity.set(id, []);
      byEntity.get(id)!.push(row);
    }
    const sent = this.legacySentTimes();
    const unknownBase: string[] = [];

    const seed = (id: string, current: Fields | null) => {
      const ref = parseRef(id);
      const history = byEntity.get(id) || [];
      byEntity.delete(id);
      const last = history[history.length - 1];
      const waitingFor = last ? [...this.targets].filter(conn => {
        const time = sent.get(conn) ?? 0;
        return last.timestamp > time;
      }) : [];
      let state: EntityState;
      if (!current) {
        // Gone from the library: only a logged deletion counts as one.
        if (last?.type !== "delete") return;
        const before = history.slice().reverse().find(row => row.type !== "delete");
        state = baselineState(before ? fromData(ref.type, ref.key, before.data, true).f : {});
        state = this.stamped(edit(state, { deleted: true, erased: true }, this.me, last.timestamp), last);
      } else {
        state = baselineState(current);
        if (history.length) state = this.replayHistory(ref, state, history);
        if (waitingFor.length && !history.slice(0, -1).some(row => row.type !== "delete")) unknownBase.push(id);
      }
      this.store.put(id, state);
      this.store.enqueue(id, waitingFor);
    };
    await this.forEachObject((id, _obj, current) => seed(id, current));
    for (const [id, mark] of this.unread) {
      const last = byEntity.get(id)?.pop();
      byEntity.delete(id); // it is not gone
      if (last && [...this.targets].some(conn => last.timestamp > (sent.get(conn) ?? 0))) mark.edited = true;
    }
    await this.saveUnread();
    for (const id of [...byEntity.keys()]) seed(id, null);
    await this.store.setMeta("upgrade", {
      clock: this.stateManager.getClock(),
      snapshots: this.stateManager.getAppliedSnapshots(),
      unknownBase,
    } satisfies UpgradeInfo);
    for (const conn of this.targets) {
      if (!sent.get(conn)) continue; // never got through a sync: connect it from the start
      await this.store.setMeta(`joined:${conn}`, true);
      await this.store.setMeta(`upgraded:${conn}`, true);
    }
    await this.store.flush();
  }

  private stamped(state: EntityState, event: ChangeEvent): EntityState {
    return { ...state, c: { ...state.c, [`${this.me}:${event.timestamp}`]: Number(event.vectorClock?.[this.me]) || 0 } };
  }

  /** Find out from this device's own old log which values it edited, and when. */
  private replayHistory(ref: EntityRef, state: EntityState, history: ChangeEvent[]): EntityState {
    const current = state.f;
    let before: Fields | null = null;
    let result = state;
    for (const event of history) {
      if (event.type === "delete") { before = null; continue; }
      const { f, isKnown } = fromData(ref.type, ref.key, event.data, true);
      const changes: Fields = {};
      for (const name of new Set([...Object.keys(f), ...Object.keys(before || {})])) {
        if (!isKnown(name) || isInternal(name)) continue;
        const edited = before ? JSON.stringify(before[name]) !== JSON.stringify(f[name]) : event.type === "modify";
        if (edited) changes[name] = f[name];
      }
      if (Object.keys(changes).length) {
        // Start from the old values, so they are remembered as replaced.
        for (const name of Object.keys(changes)) {
          if (before && !isEmpty(before[name])) result = { ...result, f: { ...result.f, [name]: before[name] } };
        }
        result = this.stamped(edit(result, changes, this.me, event.timestamp), event);
      }
      before = f;
    }
    // Later remote changes were not logged: what the library holds counts.
    const s = { ...result.s };
    for (const name of Object.keys(s)) {
      if (name !== "*" && name !== "deleted" && JSON.stringify(result.f[name]) !== JSON.stringify(current[name])) s[name] = BASELINE;
    }
    return { ...result, f: { ...current }, s };
  }

  private legacySentTimes(): Map<string, number> {
    try {
      const configs = JSON.parse(getPref("providers") || "[]");
      return new Map(configs.map((c: any) => [c.key, Number(c.lastSyncedTimestamp) || 0]));
    } catch {
      return new Map();
    }
  }

  // --- Objects that cannot be read ---

  /**
   * One damaged object must not stop the others (G-21). It is neither deleted
   * nor unchanged: it is left out, and what arrives for it is kept, until it
   * can be read. To call only with its library loaded.
   */
  private async readable(ref: EntityRef, obj: any, edited = false): Promise<boolean> {
    try {
      readObject(ref.type, obj);
      return true;
    } catch { /* load it by itself */ }
    try {
      await obj.loadAllData?.(true);
      readObject(ref.type, obj);
      return true;
    } catch (err) {
      const id = refId(ref);
      const mark = this.unread.get(id);
      if (mark) mark.edited ||= edited;
      else {
        const known = await this.store.get(id);
        this.unread.set(id, { name: `${ref.type} ${known?.f["f:title"] || known?.f.name || titleOf(obj)}`, edited, held: [] });
        logError(`Could not read ${id}, it is left out`, err);
      }
      return false;
    }
  }

  private async saveUnread(): Promise<void> {
    await this.store.setMeta("unread", [...this.unread]);
    this.showUnread();
  }

  /** Named once, not at every sync. */
  private showUnread(): void {
    const text = this.unread.size ? tr("zotcloud-notice-unread", { count: this.unread.size, names: this.unreadNames() }) : "";
    if (text === this.unreadShown) return;
    this.unreadShown = text;
    if (text) transferMonitor.notice("unread", text);
    else transferMonitor.clearNotice("unread");
  }

  private unreadNames(): string {
    const names = [...this.unread.values()].map(mark => mark.name);
    return names.slice(0, 3).join("; ") + (names.length > 3 ? "; ..." : "");
  }

  /** For what needs the whole library: replacing the cloud data with it. */
  unreadBlocker(): string[] {
    return this.unread.size ? [tr("zotcloud-error-unreadable", { count: this.unread.size, names: this.unreadNames() })] : [];
  }

  private async hold(id: string, conn: string | null, incoming: Incoming[], options: ApplyOptions): Promise<void> {
    const { held } = this.unread.get(id)!;
    const entry = { conn, options, incoming };
    if (incoming.length && !held.some(other => JSON.stringify(other) === JSON.stringify(entry))) held.push(entry);
    await this.saveUnread();
  }

  /** What became readable takes part again: first what is here, then what arrived meanwhile. */
  private async retryUnread(): Promise<void> {
    const back: string[] = [];
    for (const [id, mark] of [...this.unread]) {
      const ref = parseRef(id);
      const libraryID = libraryIDOf(ref.lib);
      if (libraryID === null) continue; // a group that is not here any more, or not editable
      await loadLibrary(libraryID);
      const obj = findObject(ref, libraryID);
      if (obj && !await this.readable(ref, obj)) continue;
      this.unread.delete(id);
      try {
        const known = await this.store.get(id);
        if (obj && (known || mark.edited)) await this.captureNow([ref], this.changed);
        else if (obj) {
          const current = readObject(ref.type, obj);
          if (isSyncable(ref.type, current)) {
            this.store.put(id, baselineState(current));
            if (ref.lib === "u") this.store.enqueue(id, this.targets);
          }
        }
        for (const { conn, options, incoming } of mark.held) {
          const from = conn && this.targets.has(conn) ? conn : null;
          await this.store.flush();
          await this.applyOne(from, id, incoming, options, new Set(from ? await this.store.queuedIds(from) : []));
        }
        await this.store.flush();
      } catch (err) {
        this.unread.set(id, mark); // everything above can be done twice
        throw err;
      }
      log(`${id} can be read again`);
      back.push(id);
    }
    if (!back.length) return;
    await this.cutCycles(back);
    await this.saveUnread();
    await this.countConflicts();
  }

  // --- Local edits ---

  /**
   * Visit every synced object of My Library and of the groups that can be
   * edited here, leaving time for the interface.
   * Throws if a library cannot be loaded: the caller must not go on as if the
   * rest were everything. Single objects that cannot be read are left out and
   * remembered, see readable().
   */
  private async forEachObject(visit: (id: string, obj: any, current: Fields) => void): Promise<void> {
    const Z = Zotero as any;
    const groups: Array<{ libraryID: number; editable: boolean }> = Z.Groups?.getAll?.() || [];
    let count = 0;
    for (const libraryID of [Zotero.Libraries.userLibraryID, ...groups.filter(g => g.editable).map(g => g.libraryID)]) {
      const lib = libOf(libraryID);
      if (!lib) continue;
      await loadLibrary(libraryID);
      const objects: Array<[EntityType, any]> = [
        ...Zotero.Collections.getByLibrary(libraryID, true, true).map((obj: any): [EntityType, any] => ["collection", obj]),
        ...(Z.Searches?.getByLibrary?.(libraryID) || []).map((obj: any): [EntityType, any] => ["search", obj]),
        ...(await Zotero.Items.getAll(libraryID, false, true)).map((obj: any): [EntityType, any] => ["item", obj]),
      ];
      for (const [type, obj] of objects) {
        const ref: EntityRef = { lib, type, key: obj.key };
        let current: Fields | undefined;
        try {
          current = readObject(type, obj);
        } catch {
          if (await this.readable(ref, obj)) current = readObject(type, obj);
        }
        // Readable again just now: retryUnread() has more to do than a visit.
        if (current && !this.unread.has(refId(ref))) visit(refId(ref), obj, current);
        if (++count % BATCH === 0) await this.store.flush();
        await breathe();
      }
    }
    await this.store.flush();
    if (this.unread.size) await this.saveUnread();
  }

  /**
   * Compare the whole library with the sync state. Objects without a state
   * become part of it as they are; differences are recorded as edits. What is
   * in a group is not sent, only what somebody changes there.
   * An object missing here is never taken for a deletion.
   */
  async scanLibrary(): Promise<void> {
    await this.exclusive(async () => {
      const states = await this.store.getMany(await this.store.allIds());
      await this.forEachObject((id, _obj, current) => {
        if (!isSyncable(parseRef(id).type, current)) return;
        const state = states.get(id);
        if (!state) {
          this.store.put(id, baselineState(current));
          if (parseRef(id).lib === "u") this.store.enqueue(id, this.targets);
          return;
        }
        const changes = localChanges(state, current);
        if (!changes) return;
        this.store.put(id, edit(state, changes, this.me, this.stateManager.nextSeq()));
        this.store.enqueue(id, this.targets);
      });
    });
  }

  /** Record what Zotero's notifier reported. Returns how many entities changed. */
  captureChanges(type: EntityType, ids: number[]): Promise<number> {
    return this.capture(() => this.refsOf(type, ids), this.changed);
  }

  private refsOf(type: EntityType, ids: number[]): EntityRef[] {
    return ids.flatMap((id) => {
      const known = identityOf(type, id);
      const lib = known && libOf(known.libraryID);
      return lib ? [{ lib, type, key: known.key }] : [];
    });
  }

  /** Zotero moves subcollections to the Trash along, without reporting them. */
  private withTrashedAlong(refs: EntityRef[]): EntityRef[] {
    const all = new Map(refs.map(ref => [refId(ref), ref]));
    for (const ref of refs) {
      if (ref.type !== "collection") continue;
      const libraryID = libraryIDOf(ref.lib);
      const obj = libraryID === null ? null : findObject(ref, libraryID);
      try {
        if (!obj?.deleted) continue;
        for (const { key } of subcollections(obj)) all.set(refId({ ...ref, key }), { ...ref, key });
      } catch { /* cannot be read: captureNow() finds that out for each */ }
    }
    return [...all.values()];
  }

  /** The new version of an object, or null if nothing that is synced changed. */
  private changed = (ref: EntityRef, state?: EntityState): EntityState | null => {
    const libraryID = libraryIDOf(ref.lib);
    const obj = libraryID === null ? null : findObject(ref, libraryID);
    if (!obj) return null;
    const current = readObject(ref.type, obj);
    if (!isSyncable(ref.type, current)) return null;
    if (!state) return newState(current, this.me, this.stateManager.nextSeq());
    const changes = localChanges(state, current);
    return changes && edit(state, changes, this.me, this.stateManager.nextSeq());
  };

  async captureErased(objects: Array<{ type: EntityType; libraryID: number; key: string }>): Promise<number> {
    const refs = objects.flatMap(({ type, libraryID, key }) => {
      const lib = libOf(libraryID);
      return lib && key ? [{ lib, type, key }] : [];
    });
    try {
      return await this.capture(() => refs, this.erased);
    } catch (err) {
      for (const ref of refs) this.unrecorded.add(refId(ref));
      try {
        const before = await this.store.getMeta<string[]>("unrecorded") || [];
        await this.store.setMeta("unrecorded", [...new Set([...before, ...this.unrecorded])]);
      } catch { /* the database itself is the problem: kept in memory */ }
      throw err;
    }
  }

  private erased = (_ref: EntityRef, state?: EntityState): EntityState | null => {
    if (state?.f.erased) return null;
    return edit(state || baselineState({}), { deleted: true, erased: true }, this.me, this.stateManager.nextSeq());
  };

  private async capture(
    find: () => EntityRef[], update: (ref: EntityRef, state?: EntityState) => EntityState | null,
  ): Promise<number> {
    // Not connected to anything: connecting compares the whole library.
    if (!this.targets.size) return 0;
    const early = !this.ready;
    const refs = find();
    try {
      await this.init();
      return await this.exclusive(() => this.captureNow(refs, update, early && this.upgraded));
    } catch (err) {
      this.missed = true;
      throw err;
    }
  }

  private async captureNow(
    refs: EntityRef[], update: (ref: EntityRef, state?: EntityState) => EntityState | null, early = false,
  ): Promise<number> {
    await loadLibraries(refs.map(ref => libraryIDOf(ref.lib)));
    refs = this.withTrashedAlong(refs);
    const states = await this.store.getMany(refs.map(refId));
    let changed = 0;
    for (const ref of refs) {
      const id = refId(ref);
      const before = states.get(id);
      let next: EntityState | null;
      try {
        next = update(ref, before);
      } catch (err) {
        const libraryID = libraryIDOf(ref.lib);
        const obj = libraryID === null ? null : findObject(ref, libraryID);
        if (!obj) throw err;
        if (!await this.readable(ref, obj, true)) {
          await this.saveUnread();
          continue;
        }
        next = update(ref, before);
      }
      // Changed while the first start was still reading the library: which
      // value was edited is only known by comparing with the cloud.
      if (!next && early && before && !before.f.deleted) {
        next = newState(before.f, this.me, this.stateManager.nextSeq());
        const upgrade = await this.store.getMeta<UpgradeInfo>("upgrade");
        if (upgrade) await this.store.setMeta("upgrade", { ...upgrade, unknownBase: [...upgrade.unknownBase, id] });
      }
      if (!next) continue;
      states.set(id, next);
      this.store.put(id, next);
      this.store.enqueue(id, this.targets);
      await this.trackConflict(ref, next, before);
      changed++;
    }
    await this.store.flush();
    await this.countConflicts();
    return changed;
  }

  // --- Remote versions ---

  /**
   * Bring versions from a connection into the library. Entities are independent:
   * one that fails is kept with its state and tried again at every sync.
   */
  async apply(
    conn: string | null, incoming: Map<string, Incoming[]>,
    options: ApplyOptions = {},
  ): Promise<ApplyReport> {
    const report: ApplyReport = { applied: 0, failed: [] };
    await breathe();
    await loadLibraries([...incoming.keys()].map(id => libraryIDOf(parseRef(id).lib)));
    const ids = this.order(incoming);
    const queued = new Set(conn ? await this.store.queuedIds(conn) : []);
    for (let i = 0; i < ids.length; i += BATCH) {
      const part = ids.slice(i, i + BATCH);
      for (const id of part) {
        const failed = await this.exclusive(() => this.applyOne(conn, id, incoming.get(id)!, options, queued));
        if (failed) report.failed.push(`${id}: ${failed}`);
        else report.applied++;
        await breathe();
      }
      await this.store.flush();
    }
    await this.exclusive(() => this.cutCycles(ids));
    await this.countConflicts();
    return report;
  }

  /**
   * Two devices moved two collections into each other. Zotero refuses such a
   * tree, so every device moves the same one, the last moved, to the top level.
   */
  private async cutCycles(ids: string[]): Promise<void> {
    for (const id of ids) {
      if (parseRef(id).type !== "collection") continue;
      const chain = new Map<string, EntityState>();
      let next: string | null = id;
      while (next && !chain.has(next)) {
        const state: EntityState | undefined = await this.store.get(next);
        if (!state) break;
        chain.set(next, state);
        next = state.f.parentKey ? refId({ ...parseRef(id), key: state.f.parentKey }) : null;
      }
      if (next !== id || !chain.has(id)) continue; // not part of a cycle
      const [cut] = [...chain].sort(([a, x], [b, y]) =>
        parseStamp(stampFor(y, "parentKey")).seq - parseStamp(stampFor(x, "parentKey")).seq || (a < b ? -1 : 1));
      if ([...chain.keys()].some(member => this.unread.has(member))) continue;
      log(`Collections contain each other, moving ${cut[0]} to the top level`);
      for (const [member, state] of [cut, ...[...chain].filter(entry => entry !== cut)]) {
        const ref = parseRef(member);
        if (libraryIDOf(ref.lib) === null) continue;
        if (member === cut[0]) await this.change(ref, state, { parentKey: undefined });
        else await this.applyOne(null, member, [], {}, new Set());
      }
    }
    await this.store.flush();
  }

  /** Entities waiting for a parent or collection, or refused by Zotero earlier. */
  async retryWaiting(): Promise<ApplyReport> {
    const ids = await this.store.waitingIds();
    return this.apply(null, new Map(ids.map(id => [id, []])));
  }

  /** Collections and parents first; cycles are cut instead of failing. */
  private order(incoming: Map<string, Incoming[]>): string[] {
    const result: string[] = [];
    const done = new Set<string>();
    const visit = (id: string) => {
      if (done.has(id) || !incoming.has(id)) return;
      done.add(id);
      const { lib, type } = parseRef(id);
      const fields = new Set<string>();
      for (const item of incoming.get(id)!) {
        if (item.kind === "event") {
          const { parentKey, collections, fields: own } = item.event.data || {};
          for (const key of collections || []) fields.add(`${lib}/collection/${key}`);
          const localParent = item.event.type === "delete" && this.localParentKey(id);
          const parent = parentKey || own?.parentKey || localParent;
          if (parent) fields.add(`${lib}/${type}/${parent}`);
        } else {
          const f = item.kind === "state" ? item.state.f : item.fields;
          for (const name of Object.keys(f)) if (name.startsWith("c:")) fields.add(`${lib}/collection/${name.slice(2)}`);
          if (f.parentKey) fields.add(`${lib}/${type}/${f.parentKey}`);
        }
      }
      for (const dependency of fields) visit(dependency);
      result.push(id);
    };
    const ids = [...incoming.keys()];
    for (const id of ids) if (parseRef(id).type === "collection") visit(id);
    for (const id of ids) visit(id);
    return result;
  }

  private localParentKey(id: string): string | null {
    const ref = parseRef(id);
    const libraryID = libraryIDOf(ref.lib);
    return libraryID === null ? null : findObject(ref, libraryID)?.parentKey || null;
  }

  private async applyOne(
    conn: string | null, id: string, incoming: Incoming[], options: ApplyOptions, queued: Set<string>, kept?: string,
  ): Promise<string | null> {
    const ref = parseRef(id);
    const libraryID = libraryIDOf(ref.lib);
    if (libraryID === null) return null; // a group this device does not have
    if (this.unread.has(id)) {
      await this.hold(id, conn, incoming, options);
      return null;
    }
    const known = await this.store.get(id);
    const hidden = await this.workBelow(ref, libraryID, incoming);

    // From here to the save nothing is awaited, so the user cannot interfere.
    let obj = findObject(ref, libraryID);
    let state = known;
    let edited = false;
    if (obj) {
      let current: Fields;
      try {
        current = readObject(ref.type, obj);
      } catch {
        // Either loaded now, or marked and then held.
        await this.readable(ref, obj);
        return this.applyOne(conn, id, incoming, options, queued, kept);
      }
      if (!state) state = baselineState(current);
      else {
        const changes = localChanges(state, current);
        if (changes) {
          state = edit(state, changes, this.me, this.stateManager.nextSeq());
          edited = true;
        }
      }
    }
    if (options.rebuild && obj && state) {
      const seen = mergeIncoming(undefined, incoming.filter(item => this.hadSeen(item)), ref, "");
      const marked = seen && markEditedSince(state, seen, mergeIncoming(undefined, incoming, ref, "")!, this.me, this.stateManager.nextSeq());
      if (marked) {
        state = marked;
        edited = true;
      }
    }
    // Only for a deletion that would take effect now, not one seen before.
    if (hidden && state && !state.f.deleted && mergeIncoming(state, incoming, ref, this.me, options.joining)?.f.deleted) {
      state = edit(state, { deleted: undefined }, this.me, this.stateManager.nextSeq());
      edited = true;
    }
    const before = state;
    const replaced: Fields = {};
    let next = options.cloudWins && state
      ? merge(state, mergeIncoming(undefined, incoming, ref, "") || state)
      : mergeIncoming(state, incoming, ref, this.me, options.joining, replaced);
    if (!next) return null;
    this.stateManager.raiseSeq(next.v[this.me] || 0); // after restoring an old profile
    if (options.cloudWins) next = await this.preferCloud(ref, before, next, incoming);
    const changed = !before || sharedForm(before) !== sharedForm(next);
    // The other device holds a first value that was replaced here long ago. It
    // cannot know that, and would ask the user.
    const settled = !!before && !options.cloudWins &&
      incoming.some(item => item.kind === "state" && replacedBaselines(before, item.state, next!));
    if (!changed && !edited && !settled && known && incoming.length && (obj || next.f.deleted) && !options.cloudWins) {
      if (conn && queued.has(id) && this.isWhatTheCloudHas(ref, next, incoming)) await this.store.dequeue(id, conn);
      // Another device still shows a conflict that is settled here.
      const theirs = options.peers && conn && !conflictsOf(next) ? incoming.filter(item => item.kind === "state") : [];
      if (theirs.some(item => item.kind === "state" && conflictsOf(item.state))) this.store.enqueue(id, [conn!]);
      return null;
    }

    const losing = JSON.stringify(replaced);
    if (losing !== "{}" && losing !== kept) {
      // On disk before the library changes: after a crash in between nothing
      // would tell any more that this value was there. Then look again.
      this.keepReplaced(ref, before || next, next, replaced);
      if (edited) {
        this.store.put(id, before!);
        this.store.enqueue(id, this.targets);
      }
      await this.store.flush();
      return this.applyOne(conn, id, incoming, options, queued, losing);
    }

    let error: string | null = null;
    const target = next.f;
    const hasContent = ref.type === "item" ? !!target.itemType : !!target.name;
    // Only entities known here and unchanged by the cloud may stay absent.
    const create = !obj && !target.deleted && hasContent &&
      (changed || !known || !incoming.length || !!options.cloudWins || !!options.restore);
    // Left absent: if it is still waiting for its parent, it goes on waiting.
    let waiting: boolean | undefined = obj || create || target.deleted ? false : undefined;
    try {
      if (create) {
        const parentMissing = ref.type === "item" && target.parentKey &&
          !Zotero.Items.getByLibraryAndKey(libraryID, target.parentKey);
        if (parentMissing) waiting = true;
        else obj = await createObject(ref, libraryID, target);
      }
      if (obj) {
        const written = writeObject(ref.type, obj, target, create);
        waiting = written.waiting;
        next = withLibrary(next, readWritten(ref.type, obj, written));
        await this.queueFile(conn, ref, libraryID, obj, next, before);
        if (written.changed) await obj.saveTx(SAVE);
      }
    } catch (err) {
      error = errorMessage(err);
      waiting = true;
      logError(`Could not apply ${id}`, err);
      // Zotero may have kept unsaved values in memory: go back to the database.
      try { await obj?.reload?.(null, true); } catch { /* new object */ }
      const stored = findObject(ref, libraryID);
      if (stored && !await this.readable(ref, stored)) {
        if (edited) {
          this.store.put(id, before!);
          this.store.enqueue(id, this.targets);
        }
        await this.hold(id, conn, incoming, options);
        return null;
      }
      if (stored) next = withLibrary(next, readObject(ref.type, stored));
    }

    this.store.put(id, next, waiting);
    if (changed || edited || settled) {
      this.store.enqueue(id, [...this.targets].filter(target => target !== conn));
      // An old device's edit next to ours can be judged differently elsewhere,
      // depending on what came first. Exchanging the results ends that.
      const revived = options.legacyPeers && changed && next.f.erased && !isGone(next);
      const judged = options.peers && changed && (incoming.some(item => item.kind === "event") ? hasOurEdits(next)
        : !!next.c && !this.isWhatTheCloudHas(ref, next, incoming));
      if (conn && (edited || settled || judged || revived || options.cloudWins && changed || options.legacyPeers && this.differsForOldPeers(ref, next, incoming))) {
        this.store.enqueue(id, [conn]);
      } else if (conn && queued.has(id) && this.isWhatTheCloudHas(ref, next, incoming)) await this.store.dequeue(id, conn);
    }
    await this.trackConflict(ref, next, before);
    await this.captureTrashedAlong(ref, obj);
    return error;
  }

  /** The clock is kept in the preferences, so it outlives the database. */
  private hadSeen(item: Incoming): boolean {
    if (item.kind === "baseline") return false;
    const [device, clock] = item.kind === "state" ? [item.device, item.clock] : [item.event.deviceId, item.event.vectorClock || {}];
    const known = this.stateManager.getClock();
    const reached = (id: string, number: number) => number > 0 && (known[id] || 0) >= number;
    if (device === this.me || reached(device, Number(clock[device]) || 0)) return true;
    // Written again later, for example in a new snapshot: is there a newer edit in it?
    const edits = item.kind === "state" ? Object.entries(item.state.v) : [];
    return edits.length > 0 && edits.every(([id, number]) => ownerOf(id) === this.me || reached(ownerOf(id), number));
  }

  /** Keep a value edited with a newer version that an old device replaced. */
  private keepReplaced(ref: EntityRef, before: EntityState, next: EntityState, replaced: Fields): void {
    const names = Object.keys(replaced);
    const stamp = stampFor(next, names[0]);
    this.store.saveConflict({
      ...this.record(ref, before, names.map(name => this.field(name, replaced[name], next.f[name])), { ...next.f }),
      localVersion: { ...before.f, ...replaced }, remote: this.side(parseStamp(stamp).device, stamp),
      canKeepBoth: false, status: "resolved", resolvedAt: Date.now(), resolution: "elsewhere",
    });
  }

  /** Zotero moved the subcollections to the Trash together with `obj`. */
  private async captureTrashedAlong(ref: EntityRef, obj: any): Promise<void> {
    if (ref.type !== "collection" || !obj?.deleted) return;
    let subs: any[];
    try { subs = subcollections(obj); } catch { return; } // one below cannot be read; looked at again at the next start
    await this.captureNow(subs.map(sub => ({ ...ref, key: sub.key })), this.changed);
  }

  private isWhatTheCloudHas(ref: EntityRef, state: EntityState, incoming: Incoming[]): boolean {
    const cloud = mergeIncoming(undefined, incoming, ref, "");
    return !!cloud && sharedForm(cloud) === sharedForm(state);
  }

  /** 0.1.11 cannot merge: send it the result, or it keeps only one side. */
  private differsForOldPeers(ref: EntityRef, state: EntityState, incoming: Incoming[]): boolean {
    const last = incoming[incoming.length - 1];
    if (!last || last.kind === "baseline" || state.f.deleted) return false;
    const disputed = conflictsOf(state);
    const { f, isKnown } = last.kind === "event"
      ? fromData(ref.type, ref.key, last.event.data, true)
      : { f: last.state.f, isKnown: () => true };
    return [...new Set([...Object.keys(state.f), ...Object.keys(f)])].some(name =>
      isKnown(name) && !isInternal(name) && !disputed?.[name] && name !== "dateModified" && name !== "dateAdded" &&
      JSON.stringify(state.f[name]) !== JSON.stringify(f[name]));
  }

  /**
   * Deleting a parent hides everything below it. Has this device added or
   * changed something there that the deleting device did not know about?
   */
  private async workBelow(ref: EntityRef, libraryID: number, incoming: Incoming[]): Promise<boolean> {
    let clock: Record<string, number> | null = null;
    for (const item of incoming) {
      if (item.kind === "event" && item.event.type === "delete") clock = item.event.vectorClock || {};
      else if (item.kind === "state" && item.state.f.deleted) clock = item.clock;
      else if (item.kind !== "baseline") clock = null;
    }
    const item = clock && findObject(ref, libraryID);
    if (!clock || !item || item.deleted) return false;
    // The parent was kept because of a conflict: do not take it apart.
    if (item.parentKey && (await this.store.openConflict(refId({ ...ref, key: item.parentKey })))?.kind === "delete") return true;
    const below: EntityRef[] = [];
    const collect = (parent: any) => {
      const ids = parent.isRegularItem?.() ? [...parent.getNotes(true), ...parent.getAttachments(true)] : [];
      const children = ids.map((id: number) => Zotero.Items.get(id));
      if (parent.isFileAttachment?.()) children.push(...parent.getAnnotations(true));
      for (const child of children) {
        if (!child) continue;
        below.push({ lib: ref.lib, type: "item", key: child.key });
        collect(child);
      }
    };
    try {
      if (ref.type === "item") collect(item);
      else if (ref.type === "collection") {
        for (const sub of subcollections(item)) if (!sub.deleted) below.push({ ...ref, key: sub.key });
      }
    } catch {
      return true; // nobody can tell what is there
    }
    if (below.some(child => this.unread.get(refId(child))?.edited)) return true;
    const seen = Number(clock[this.me]) || 0;
    const states = await this.store.getMany(below.map(refId));
    for (const childRef of below) {
      const state = states.get(refId(childRef));
      if (!state) return true; // not even recorded yet
      const stamps = new Set([...Object.keys(state.f), "deleted"].map(name => stampFor(state, name)));
      for (const stamp of stamps) {
        const { device, seq } = parseStamp(stamp);
        if (device === this.me && (state.c?.[stamp] ?? seq) > seen) return true;
      }
    }
    return false;
  }

  /** "Pull Cloud -> Local": the cloud's value wins, the local one is archived. */
  private async preferCloud(
    ref: EntityRef, before: EntityState | undefined, merged: EntityState, incoming: Incoming[],
  ): Promise<EntityState> {
    const cloud = mergeIncoming(undefined, incoming, ref, "");
    if (!before || !cloud) return merged;
    const values: Fields = {};
    const disputed = conflictsOf(cloud), open = conflictsOf(merged);
    for (const name of new Set([...Object.keys(merged.f), ...Object.keys(cloud.f), ...Object.keys(open || {})])) {
      if (isInternal(name) || name === "dateAdded" || name === "dateModified") continue;
      if (disputed?.[name]) continue; // still undecided in the cloud
      if (open?.[name] || JSON.stringify(merged.f[name]) !== JSON.stringify(cloud.f[name])) values[name] = cloud.f[name];
    }
    if (!Object.keys(values).length) return merged;
    const fields = Object.keys(values).map(name => this.field(name, before.f[name], values[name]));
    if (fields.some(field => !isEmpty(field.local))) {
      this.store.saveConflict({
        ...this.record(ref, before, fields, { ...cloud.f }), status: "resolved", resolvedAt: Date.now(), resolution: "pull",
      });
    }
    return decide(merged, values, this.me, this.stateManager.nextSeq());
  }

  /** Queue the file before the item is saved, so quitting in between is safe. */
  private async queueFile(
    conn: string | null, ref: EntityRef, libraryID: number, obj: any, state: EntityState, before?: EntityState,
  ): Promise<void> {
    if (ref.type !== "item" || !state.f.hash || !obj.isAttachment() || state.f.linkMode === "linked_file") return;
    if (before && obj.id) {
      if (before.f.hash === state.f.hash) return;
      // Only the name of a file this item had all along. If it is not on this
      // computer, that may be on purpose: it is listed as missing instead.
      if (!before.f.hash && stampFor(before, "linkMode") === BASELINE) return;
    }
    if (!getPref("syncAttachments")) return;
    const source = conn || [...this.targets][0];
    if (source) await PendingDownloads.add(source, libraryID, ref.key, state.f.hash);
  }

  /** Collections inside others: 0.1.11 / rc.1 did not send those that were there when it connected. */
  async subcollectionIds(): Promise<string[]> {
    const states = await this.store.getMany((await this.store.allIds()).filter(id => parseRef(id).type === "collection"));
    return [...states].filter(([, { f }]) => f.parentKey && !f.deleted).map(([id]) => id);
  }

  // --- Reading the cloud's answer to "what is not there yet" ---

  /** After connecting: send what the cloud does not have in the same version. */
  async queueMissing(conn: string, cloud: Map<string, Incoming[]>): Promise<number> {
    return this.exclusive(async () => {
      let count = 0;
      const states = await this.store.getMany(await this.store.allIds());
      for (const [id, state] of states) {
        await breathe();
        const ref = parseRef(id);
        if (!isSyncable(ref.type, state.f) || ref.lib !== "u" && isUntouched(state)) continue;
        if (!this.cloudHas(ref, state, cloud.get(id) || [])) {
          this.store.enqueue(id, [conn]);
          count++;
        }
      }
      await this.store.flush();
      return count;
    });
  }

  private cloudHas(ref: EntityRef, state: EntityState, incoming: Incoming[]): boolean {
    const remote = mergeIncoming(undefined, incoming, ref, "");
    // Send deletions too: another device's file about it may appear later.
    if (!remote) return false;
    if (sharedForm(remote) === sharedForm(state)) return true;
    // Written by an old version: enough if everything it can express is equal.
    if (conflictsOf(state) || incoming.some(item => item.kind === "state")) return false;
    const { isKnown } = fromData(ref.type, ref.key, {}, true);
    return [...new Set([...Object.keys(remote.f), ...Object.keys(state.f)])].every(name =>
      (!isKnown(name) && name !== "deleted") || sameValue(remote.f[name], state.f[name]));
  }

  /** The uploaded file's hash is part of the item, so other devices can fetch it. */
  async setFileHash(id: string, hash: string): Promise<void> {
    await this.exclusive(async () => {
      const state = await this.store.get(id);
      if (!state || state.f.hash === hash) return;
      this.store.put(id, edit(state, { hash }, this.me, this.stateManager.nextSeq()));
      this.store.enqueue(id, this.targets);
      await this.store.flush();
    });
  }

  /** Unsent edits from before the upgrade: compare with the last cloud version. */
  async setUnknownBases(bases: Map<string, Fields>): Promise<void> {
    await this.exclusive(async () => {
      for (const [id, base] of bases) {
        const state = await this.store.get(id);
        if (!state) continue;
        const { type, key } = parseRef(id);
        const s = { ...state.s }, o = { ...state.o };
        for (const name of new Set([...Object.keys(state.f), ...Object.keys(base)])) {
          const stamp = stampFor(state, name);
          if (stamp === BASELINE || parseStamp(stamp).device !== this.me) continue;
          if (JSON.stringify(base[name]) === JSON.stringify(state.f[name])) s[name] = BASELINE;
          else if (!isEmpty(base[name])) {
            o[name] = edit(baselineState({ [name]: base[name] }), { [name]: undefined }, this.me, 1).o?.[name] || [];
          }
        }
        log(`Found the previous version of unsent ${type} ${key}`);
        this.store.put(id, { ...state, s, o });
      }
      await this.store.flush();
    });
  }

  // --- Conflicts ---

  private side(deviceId: string, stamp: string): ConflictSide {
    deviceId = ownerOf(deviceId);
    const names = this.deviceNames;
    const { seq } = parseStamp(stamp);
    return {
      deviceId,
      deviceName: deviceId === this.me ? this.stateManager.getDeviceName() : names[deviceId] || deviceId.slice(0, 8) || "Unknown",
      date: seq,
    };
  }

  /** Device names from the cloud manifests. */
  deviceNames: Record<string, string> = {};

  private field(name: string, local: any, remote: any, others: any[] = []): ConflictField {
    const label = name === "deleted" ? "Trash" : name === "parentKey" ? "parent"
      : name.replace(/^f:/, "").replace(/^a:/, "annotation ").replace(/^t:/, "tag ").replace(/^c:/, "collection ").replace(/^r:/, "related ");
    return { name, label, local: local ?? null, remote: remote ?? null, ...(others.length ? { others } : {}) };
  }

  private record(ref: EntityRef, state: EntityState, fields: ConflictField[], remoteVersion: Fields): ConflictRecord {
    const newest = (values: Array<string | undefined>) => values.filter((s): s is string => !!s)
      .reduce((a, b) => parseStamp(a).seq >= parseStamp(b).seq ? a : b, BASELINE);
    const names = fields.map(field => field.name);
    const localStamp = newest(names.map(name => stampFor(state, name)));
    const remoteStamp = newest(names.map(name => conflictsOf(state)?.[name]?.[0]?.s));
    const kind = names.includes("deleted") ? "delete" : "edit";
    return {
      id: generateUUID(),
      entity: refId(ref),
      entityType: ref.type,
      entityKey: ref.key,
      title: this.title(ref, state),
      status: "open",
      kind,
      local: this.side(this.me, localStamp),
      remote: this.side(parseStamp(remoteStamp).device, remoteStamp),
      fields,
      canKeepBoth: kind === "edit" && ref.type !== "search" &&
        !["attachment", "annotation"].includes(state.f.itemType) && !names.includes("itemType"),
      createdAt: Date.now(),
      localVersion: { ...state.f },
      remoteVersion: { ...remoteVersion },
    };
  }

  private title(ref: EntityRef, state: EntityState): string {
    const libraryID = libraryIDOf(ref.lib);
    const obj = libraryID === null ? null : findObject(ref, libraryID);
    const text = state.f["f:title"] || state.f.name || obj?.getDisplayTitle?.() || state.f["a:text"] || state.f["a:comment"] ||
      String(state.f.note || "").replace(/<[^>]*>/g, " ").trim().slice(0, 80);
    return text || ref.key;
  }

  /** Keep the stored conflict of an entity in step with its state. */
  private async trackConflict(ref: EntityRef, state: EntityState, before?: EntityState): Promise<void> {
    const siblings = conflictsOf(state);
    if (!siblings && !(before && conflictsOf(before))) return;
    const id = refId(ref);
    const open = await this.store.openConflict(id);
    if (!siblings) {
      if (!open) return;
      const parent = open.parent && await this.store.conflict(open.parent);
      this.store.saveConflict({
        ...open, parent: parent ? open.parent : undefined, status: "resolved", resolvedAt: Date.now(), resolution: "elsewhere",
        ...(before ? { localVersion: { ...before.f } } : {}),
      });
    } else {
      const remoteVersion: Fields = { ...state.f };
      const fields = Object.entries(siblings).map(([name, [first, ...others]]) => {
        remoteVersion[name] = first.v;
        return this.field(name, state.f[name], first.v, others.map(sibling => sibling.v));
      });
      const record = this.record(ref, state, fields, remoteVersion);
      const parent = record.kind === "delete" && state.f.parentKey
        ? await this.store.openConflict(refId({ ...ref, key: state.f.parentKey })) : undefined;
      if (parent?.kind === "delete") record.parent = parent.parent || parent.id;
      this.store.saveConflict(open ? { ...record, id: open.id, createdAt: open.createdAt } : record);
      if (!open && !record.parent) {
        transferMonitor.record("info", record.kind === "delete"
          ? `Conflict: "${record.title}" was deleted on one device and changed on another; kept as it is here`
          : `Conflict: "${record.title}" (${fields.map(f => f.label).join(", ")}) was also changed on ${record.remote.deviceName}; your version stays, the other one is kept too`);
      }
    }
    this.conflictsChanged = true;
  }

  private async countConflicts(): Promise<void> {
    if (!this.conflictsChanged) return;
    this.conflictsChanged = false;
    this.stateManager.conflictCount = (await this.openConflicts()).length;
  }

  /** A child's conflict is decided with its parent's, while that one is open. */
  private async openConflicts(): Promise<ConflictRecord[]> {
    const open = await this.store.conflicts("open");
    const ids = new Set(open.map(c => c.id));
    return open.filter(c => !c.parent || !ids.has(c.parent));
  }

  async listConflicts(options: { resolved?: boolean } = {}): Promise<ConflictRecord[]> {
    await this.init();
    return options.resolved ? (await this.store.conflicts("resolved")).filter(c => !c.parent) : this.openConflicts();
  }

  /**
   * Decide a conflict for all devices. "local" keeps what is in the library,
   * "remote" takes the other version, "both" keeps the local one and adds the
   * other as a copy. The version not kept stays available for restoring.
   */
  async resolveConflict(conflictID: string, choice: ConflictChoice): Promise<void> {
    await this.init();
    await this.exclusive(async () => {
      const conflict = await this.store.conflict(conflictID);
      if (!conflict || conflict.status !== "open") throw new Error("This conflict no longer exists.");
      if (choice === "both" && !conflict.canKeepBoth) throw new Error("Both versions cannot be kept for this conflict.");
      const parts = [conflict, ...(await this.store.conflicts("open")).filter(c => c.parent === conflict.id)];
      await loadLibraries(parts.map(part => libraryIDOf(parseRef(part.entity).lib)));
      await this.requireReadable(parts);
      for (const part of parts) {
        const ref = parseRef(part.entity);
        const state = await this.store.get(part.entity);
        const open = state && conflictsOf(state);
        if (!state || !open) continue;
        if (choice === "both") await this.addCopy(ref, state, part);
        const values: Fields = {};
        for (const [name, siblings] of Object.entries(open)) values[name] = choice === "remote" ? siblings[0].v : state.f[name];
        await this.change(ref, state, values);
        this.store.saveConflict({
          ...part, parent: part === conflict ? undefined : part.parent, localVersion: { ...state.f }, status: "resolved", resolvedAt: Date.now(), resolution: choice,
        });
      }
      await this.store.flush();
      this.conflictsChanged = true;
      await this.countConflicts();
    });
    await this.retryWaiting();
  }

  /**
   * Put back the version that was not kept. The present one is archived in
   * turn, so this can be undone too. Returns the ID of that new record.
   */
  async restoreFromConflict(conflictID: string): Promise<string> {
    await this.init();
    const archived = await this.exclusive(async () => {
      const conflict = await this.store.conflict(conflictID);
      if (!conflict || conflict.status !== "resolved") throw new Error("Only a resolved conflict can be restored.");
      // What was decided together with it comes back together with it.
      const parts = [conflict, ...(await this.store.conflicts("resolved")).filter(c => c.parent === conflict.id)];
      await loadLibraries(parts.map(part => libraryIDOf(parseRef(part.entity).lib)));
      await this.requireReadable(parts);
      let first: ConflictRecord | undefined;
      for (const part of parts) {
        const ref = parseRef(part.entity);
        const state = await this.store.get(part.entity);
        if (!state) {
          if (part === conflict) throw new Error("This item is no longer known.");
          continue;
        }
        const lost = part.resolution === "local" || part.resolution === "both" ? part.remoteVersion : part.localVersion;
        const values: Fields = {};
        for (const { name } of part.fields) values[name] = lost[name] ?? undefined;
        const fields = part.fields.map(({ name }) => this.field(name, state.f[name], values[name]));
        const record: ConflictRecord = {
          ...this.record(ref, state, fields, { ...state.f, ...values }),
          ...(first ? { parent: first.id } : {}),
          status: "resolved", resolvedAt: Date.now(), resolution: "restored",
        };
        first ||= record;
        this.store.saveConflict(record);
        await this.change(ref, state, values);
      }
      await this.store.flush();
      return first!.id;
    });
    await this.retryWaiting();
    return archived;
  }

  /** Before the first of them is changed. */
  private async requireReadable(parts: ConflictRecord[]): Promise<void> {
    for (const { entity } of parts) {
      const ref = parseRef(entity);
      const libraryID = libraryIDOf(ref.lib);
      const obj = libraryID === null ? null : findObject(ref, libraryID);
      if (this.unread.has(entity) || obj && !await this.readable(ref, obj)) {
        const { name } = this.unread.get(entity)!;
        await this.saveUnread();
        throw new Error(tr("zotcloud-error-unreadable", { count: 1, names: name }));
      }
    }
  }

  /** Give values of an entity by decision, in the library and for all devices. */
  private async change(ref: EntityRef, state: EntityState, values: Fields): Promise<void> {
    const id = refId(ref);
    const libraryID = libraryIDOf(ref.lib);
    if (libraryID === null) throw new Error("This library is not available or read-only on this device.");
    let obj = findObject(ref, libraryID);
    if (obj) {
      const changes = localChanges(state, readObject(ref.type, obj));
      if (changes) state = edit(state, changes, this.me, this.stateManager.nextSeq());
    }
    const next = decide(state, values, this.me, this.stateManager.nextSeq());
    let waiting = false;
    const create = !obj && !next.f.deleted;
    if (create) {
      if (next.f.parentKey && !Zotero.Items.getByLibraryAndKey(libraryID, next.f.parentKey)) waiting = ref.type === "item";
      if (!waiting) obj = await createObject(ref, libraryID, next.f);
    }
    let saved = next;
    if (obj) {
      const written = writeObject(ref.type, obj, next.f, create);
      waiting = written.waiting;
      saved = withLibrary(next, readWritten(ref.type, obj, written));
      await this.queueFile(null, ref, libraryID, obj, saved, create ? undefined : state);
      if (written.changed) await obj.saveTx(SAVE);
    }
    this.store.put(id, saved, waiting);
    this.store.enqueue(id, this.targets);
    await this.captureTrashedAlong(ref, obj);
  }

  private async addCopy(ref: EntityRef, state: EntityState, conflict: ConflictRecord): Promise<void> {
    const libraryID = libraryIDOf(ref.lib);
    if (libraryID === null) throw new Error("This library is not available or read-only on this device.");
    const f: Fields = { ...state.f };
    for (const [name, siblings] of Object.entries(conflictsOf(state) || {})) f[name] = siblings[0].v;
    delete f.deleted;
    if (ref.type === "collection") f.name = `${f.name} (${conflict.remote.deviceName})`;
    const copy: EntityRef = { ...ref, key: (Zotero as any).DataObjectUtilities.generateKey() };
    const obj = await createObject(copy, libraryID, f);
    writeObject(ref.type, obj, f, true);
    await obj.saveTx(SAVE);
    const current = readObject(ref.type, obj);
    this.store.put(refId(copy), newState(current, this.me, this.stateManager.nextSeq()));
    this.store.enqueue(refId(copy), this.targets);
  }
}
