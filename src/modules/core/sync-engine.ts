import { connectionNotice, upgradeSecrets } from "./credentials";
import { CloudManifest, ConflictChoice, ConflictRecord } from "./types";
import { StateManager } from "./state-manager";
import { MANIFEST_PATH } from "./attachment-manifest";
import { CloudChanges, CloudLog, DamagedFile, manifestRepair, PreparedSnapshot, Remote } from "./cloud-log";
import { libOf, libraryIDOf, parseRef, refId } from "./entity";
import { ApplyOptions, Replica } from "./replica";
import { loadLibraries, loadLibrary, titleOf } from "./library-data";
import { transferSlots } from "./queue-manager";
import { AttachmentSync } from "./attachment-sync";
import { PendingDownloads } from "./pending-downloads";
import { PendingUploads } from "./pending-uploads";
import { FileConflict, FileState } from "./file-state";
import {
  acceptChange, drainDownloads, drainUploads, findChangedFiles, forgetFilesOfOtherFolder, listMissingFiles, MissingFile, queueMissingFiles,
  queueUnsyncedFiles, recoverMissingFiles, resolveFileConflict, showFileConflicts, TransferTotals,
} from "./file-sync";
import {
  AbandonPlan, abandonOperation, CloudTarget, executePush, executeRemoval, localHashes, planAbandon, planCleanupTarget, planDeleteTarget,
  planPushTarget, PushPlan, RemovalPlan, RemovalResult, PushContent, resumePush,
} from "./cloud-plan";
import { Operation, OperationJournal } from "./operation-journal";
import { closeStore } from "./store";
import { normalizeCloudFolder } from "../utils/remote-path";
import { TransferCancelledError, transferMonitor } from "./transfer-monitor";
import { activeLibraryItems } from "./snapshot";
import { CloudProvider } from "../providers/provider";
import { CloudGate, gated } from "../providers/cloud-gate";
import { debounce } from "../utils/debounce";
import { log, logError } from "../utils/logger";
import { errorMessage, isNotFoundError } from "../utils/transfer";
import { getPref } from "../utils/prefs";
import { sealProvider } from "../utils/lifecycle";
import { tr } from "../utils/l10n";

/**
 * A single provider connection with its own cloud folder and sync state.
 * Multiple connections can be active simultaneously.
 */
export interface ProviderConnection {
  key: string;
  provider: CloudGate;
  cloudFolder: string;
  attachmentSync: AttachmentSync;
  lastSyncedTimestamp: number;
  enabled: boolean;
}

/** Serializable config for saving/restoring provider connections */
export interface ProviderConnectionConfig {
  key: string;
  type: string;
  cloudFolder: string;
  lastSyncedTimestamp: number;
  enabled: boolean;
}

/**
 * SyncEngine orchestrates the full sync cycle: read remote changes, merge them
 * into the library (replica.ts), then send local ones (cloud-log.ts).
 *
 * Supports multiple simultaneous cloud providers. Each provider has its own
 * cloud folder, manifest, and sync tracking. Changes are pushed to ALL
 * connected providers and pulled from ALL providers.
 *
 * Metadata functions get the connection as an argument; only one operation runs
 * at a time (`_isSyncing`).
 */
/** Providers already checked for files that earlier versions left missing. */
const MISSING_CHECKED_PREF = "extensions.zotcloud.missingFilesChecked";

export class SyncEngine {
  private stateManager: StateManager;
  readonly replica: Replica;
  private cloudLog: CloudLog;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private debouncedSync: () => void;
  private _isSyncing = false;
  private _stopped = false;
  /** Why the last upload run left files in the queue. */
  private uploadsStoppedBy?: Error;

  // Multi-provider: array of active connections
  private connections: ProviderConnection[] = [];

  // Active provider/cloudFolder/attachmentSync — swapped during sync iteration.
  // Also serves as backward-compatible single-provider access.
  private provider: CloudProvider | null = null;
  private attachmentSync: AttachmentSync | null = null;
  private _activeCloudFolder: string = "";

  constructor(stateManager: StateManager, replica: Replica) {
    this.stateManager = stateManager;
    this.replica = replica;
    this.cloudLog = new CloudLog(stateManager, replica);
    // Edits made before the providers are restored must be recorded too.
    for (const config of SyncEngine.loadConnectionConfigs()) {
      if (config.enabled) replica.targets.add(config.key);
    }

    const debounceMs = getPref("syncDebounceMs") || 30000;
    this.debouncedSync = debounce(() => this.syncNow(), debounceMs);
  }

  // --- Provider management ---

  /** Add a provider connection. If key already exists, replaces it. */
  addProvider(key: string, signedIn: CloudProvider, cloudFolder?: string): void {
    const folder = cloudFolder ||
      getPref("cloudFolderPath") ||
      "/ZotCloud";
    // From here on nobody reaches the provider except through the gate.
    const provider = gated(signedIn, key, folder);

    // Remove existing connection with same key
    this.connections = this.connections.filter(c => c.key !== key);

    const conn: ProviderConnection = {
      key,
      provider,
      cloudFolder: folder,
      attachmentSync: new AttachmentSync(provider, this.stateManager, folder, key),
      lastSyncedTimestamp: 0,
      enabled: true,
    };

    // Restore lastSyncedTimestamp from saved config if available
    try {
      const savedConfigs = JSON.parse(
        getPref("providers") || "[]",
      ) as ProviderConnectionConfig[];
      const saved = savedConfigs.find(c => c.key === key);
      if (saved) {
        conn.lastSyncedTimestamp = saved.lastSyncedTimestamp || 0;
      }
    } catch { /* parse error, ignore */ }

    this.connections.push(conn);
    if (this._stopped) sealProvider(provider); // e.g. a sign-in that outlived the add-on
    this.replica.targets.add(key);

    // Set as active provider (backward compat), but not under a running sync
    if (!this._isSyncing) this.activate(conn);

    log(`Provider added: ${key} (${provider.getName()}) → ${folder}`);
    this.saveConnectionState();
  }

  /** Remove a provider connection by key */
  removeProvider(key: string): void {
    this.connections = this.connections.filter(c => c.key !== key);
    this.replica.targets.delete(key);
    // Forget the saved entry too: saveConnectionState keeps the ones it does not know.
    Zotero.Prefs.set("extensions.zotcloud.providers",
      JSON.stringify(SyncEngine.savedConfigs().filter(c => c.key !== key)));

    // Update active provider to first remaining connection
    if (this._isSyncing) {
      log("Removed while a sync is running; the next one leaves it out");
    } else if (this.connections.length > 0) {
      this.activate(this.connections[0]);
    } else {
      this.provider = null;
      this.attachmentSync = null;
      this._activeCloudFolder = "";
    }

    log(`Provider removed: ${key}`);
    this.saveConnectionState();
    transferMonitor.clearNotice(`sync:${key}`);
    // The queue is kept: reconnecting continues where the downloads stopped.
    this.showPendingFailures()
      .catch(err => logError("Could not read pending downloads", err));
  }

  /**
   * Set the active cloud provider (backward compat).
   * Adds or replaces the connection using the provider type from prefs as key.
   */
  setProvider(provider: CloudProvider) {
    const key = getPref("provider") || "default";
    this.addProvider(key, provider);
  }

  /** Get the first active provider (backward compat) */
  getProvider(): CloudProvider | null {
    if (this.connections.length > 0) return this.connections[0].provider;
    return this.provider;
  }

  /** Get a specific connection by key */
  getConnection(key: string): ProviderConnection | undefined {
    return this.connections.find(c => c.key === key);
  }

  /** Get all active connections */
  getConnections(): ProviderConnection[] {
    return [...this.connections];
  }

  /** Get the attachment sync module (from first connection or active) */
  getAttachmentSync(): AttachmentSync | null {
    if (this.connections.length > 0) return this.connections[0].attachmentSync;
    return this.attachmentSync;
  }

  // --- Conflicts, for the UI ---

  /** Values changed on two devices; the local version is in the library. */
  listConflicts(options: { resolved?: boolean } = {}): Promise<ConflictRecord[]> {
    return this.replica.listConflicts(options);
  }

  /** Decide a conflict for all devices. The other version can be restored later. */
  async resolveConflict(id: string, choice: ConflictChoice): Promise<void> {
    await this.replica.resolveConflict(id, choice);
    await this.showConflicts();
    this.scheduleSync();
  }

  /** Bring back the version that was not kept. Returns the ID that undoes this. */
  async restoreFromConflict(id: string): Promise<string> {
    const undo = await this.replica.restoreFromConflict(id);
    this.scheduleSync();
    return undo;
  }

  private async showConflicts(): Promise<void> {
    const count = this.stateManager.conflictCount;
    if (count > 0) {
      transferMonitor.notice("conflicts", tr("zotcloud-notice-conflicts", { count }));
    } else {
      transferMonitor.clearNotice("conflicts");
    }
    if (!this._isSyncing && this.stateManager.status !== "error") {
      this.stateManager.status = count > 0 ? "conflict" : "idle";
    }
  }

  /** Schedule a debounced sync (called after item changes) */
  scheduleSync() {
    if (!this._stopped) this.debouncedSync();
  }

  /** (Re)start the periodic timer. An interval of 0 is "Manual only". */
  startPeriodicSync() {
    this.stopPeriodicSync();
    const interval = Number(getPref("syncInterval"));
    if (this._stopped || !(interval > 0)) return;
    this.syncTimer = setInterval(() => this.syncNow(), interval);
    log(`Periodic sync started (every ${interval / 1000}s)`);
  }

  /** Stop periodic sync timer */
  stopPeriodicSync() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  /**
   * Stop for good (the add-on is disabled or replaced): no timer, and no
   * request leaves this engine afterwards. To only end the periodic timer,
   * use stopPeriodicSync().
   */
  stop() {
    this._stopped = true;
    this.stopPeriodicSync();
    transferMonitor.token.cancel();
    transferSlots.stop();
    for (const conn of this.connections) sealProvider(conn.provider);
    sealProvider(this.provider);
    this.closeStoreWhenIdle().catch(err => logError("Could not close the database", err));
  }

  /** A run that is winding down still records how far it got. */
  private async closeStoreWhenIdle(): Promise<void> {
    for (let i = 0; i < 50 && this._isSyncing; i++) await new Promise(resolve => setTimeout(resolve, 100));
    await this.replica.close();
    await closeStore(true);
  }

  /**
   * True once stop() was called. Every loop that uploads, deletes or applies
   * must check it (or call throwIfStopped) before its next step.
   */
  get stopped(): boolean {
    return this._stopped;
  }

  throwIfStopped(): void {
    if (this._stopped) throw new TransferCancelledError();
  }

  get isSyncing(): boolean {
    return this._isSyncing;
  }

  // --- Damaged files in the cloud ---

  /** By connection, as found by the last run. */
  private damaged = new Map<string, DamagedFile[]>();

  damagedFiles(connKey: string): DamagedFile[] {
    return this.damaged.get(connKey) || [];
  }

  private async readChanges(remote: Remote, manifest: CloudManifest, all: boolean, repeat = false): Promise<CloudChanges> {
    const changes = await this.cloudLog.read(remote, manifest, all, repeat);
    this.damaged.set(remote.key, changes.damaged);
    return changes;
  }

  /** The user decided: what is only in these files will be missing here. They stay in the cloud. */
  async goOnWithout(connKey: string, files: DamagedFile[]): Promise<void> {
    await this.runExclusive(async () => {
      await this.replica.init();
      await this.replica.store.markApplied(connKey, files.map(file => file.mark));
      this.damaged.delete(connKey);
      transferMonitor.record("info", `${connKey}: going on without ${files.map(file => file.name).join(", ")}`);
    });
  }

  /**
   * On an explicit click: replace the lists of an encrypted folder that cannot
   * be opened by new ones, made from the files in the folder and what this
   * computer knows. The damaged ones are kept as copies; nothing is deleted.
   */
  async rebuildLists(connKey: string): Promise<{ copies: string[]; unlisted: number }> {
    const conn = this.connections.find(c => c.key === connKey);
    if (!conn) throw new Error(`Connection ${connKey} not found`);
    return this.runExclusive(async () => {
      await this.prepare();
      const remote = this.remoteOf(conn);
      const copies: string[] = [];
      let unlisted = 0;
      const rebuild = async (path: string, make: (version: string | null) => Promise<void>) => {
        let aside: { version: string | null; copy: string } | null;
        try {
          aside = await conn.provider.setAside(`${remote.folder}/${path}`, manifestRepair.wait);
        } catch (err) {
          if (isNotFoundError(err)) return; // missing is not damaged
          throw err;
        }
        if (!aside) return;
        await make(aside.version);
        copies.push(aside.copy);
        transferMonitor.record("info", `${connKey}: ${path} was made again; the damaged one is in ${aside.copy}`);
      };
      await rebuild("manifest.json", version => this.cloudLog.rebuildManifest(remote, version));
      await rebuild(MANIFEST_PATH, async (version) => {
        const { store } = this.replica;
        const owners = new Map<string, { itemKey: string; name: string }>();
        for (const [id, { f }] of await store.getMany(await store.allIds())) {
          if (f.hash) owners.set(f.hash, { itemKey: parseRef(id).key, name: f.filename || "" });
        }
        unlisted = await conn.attachmentSync.manifests.rebuild(version, owners);
      });
      return { copies, unlisted };
    });
  }

  /** Run something that writes to the cloud while no sync runs beside it. */
  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    if (this._isSyncing) throw new Error(tr("zotcloud-error-busy"));
    this._isSyncing = true;
    try {
      return await task();
    } finally {
      this._isSyncing = false;
    }
  }

  // --- Background attachment downloads ---

  /** To call before anything that reads the library, also for a plan. */
  private async prepare(): Promise<void> {
    await this.replica.init();
    await this.replica.settled();
    const files: Array<{ libraryID: number }> = await FileState.conflicts();
    for (const { key } of this.connections) files.push(...await PendingDownloads.all(key), ...await PendingUploads.all(key));
    await loadLibraries([Zotero.Libraries.userLibraryID, ...files.map(file => file.libraryID)]);
  }

  private activate(conn: ProviderConnection): void {
    this.provider = conn.provider;
    this._activeCloudFolder = conn.cloudFolder;
    this.attachmentSync = conn.attachmentSync;
  }

  private remoteOf(conn: ProviderConnection): Remote {
    return { key: conn.key, provider: conn.provider, folder: conn.cloudFolder };
  }

  /** Key of the connection currently swapped in as active. */
  private activeKey(): string {
    return this.connections.find(c => c.attachmentSync === this.attachmentSync)?.key || "default";
  }

  private activeConnection(): { key: string; attachmentSync: AttachmentSync } {
    return { key: this.activeKey(), attachmentSync: this.attachmentSync! };
  }

  /** Show stored failures of the connected providers in the indicator. */
  async showPendingFailures(): Promise<void> {
    const failed = new Map<string, { libraryID: number; itemKey: string; lastError: string | null }>();
    const connected = (key: string) => this.connections.some(c => c.key === key);
    for (const e of await PendingDownloads.withErrors()) {
      if (connected(e.provider)) failed.set(AttachmentSync.downloadKey(e.provider, e.libraryID, e.itemKey), e);
    }
    for (const e of await PendingUploads.withErrors()) {
      if (connected(e.connection)) failed.set(AttachmentSync.uploadKey(e.connection, e.libraryID, e.itemKey), e);
    }
    for (const { key } of transferMonitor.getState().failures) {
      if (/^(up|down)load:/.test(key) && !failed.has(key)) transferMonitor.clearFailure(key);
    }
    for (const [key, entry] of failed) {
      await loadLibrary(entry.libraryID);
      const item = Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey) as any;
      const name = item ? titleOf(item) : entry.itemKey;
      transferMonitor.setFailure(key, `${name}: ${entry.lastError}`);
    }
    await showFileConflicts();
    await this.showInterruptedOperations();
  }

  /**
   * Queue and download now. Files the user removed from this computer are left
   * out unless `includeRemoved`. A cancelled download stays queued.
   */
  private async downloadMissingFiles(includeRemoved: boolean): Promise<void> {
    if (!this.attachmentSync || !getPref("syncAttachments")) return;
    const conn = this.activeConnection();
    const { files } = await conn.attachmentSync.manifests.read();
    const { skippedRemoved } = await queueMissingFiles(conn, files, includeRemoved);
    if (skippedRemoved > 0) {
      transferMonitor.record("info",
        `${skippedRemoved} file(s) that were removed from this computer were not downloaded again`);
    }
    const run = await drainDownloads(conn, true);
    if (run.cancelled) {
      throw new TransferCancelledError(`Cancelled: ${run.total - run.done} of ${run.total} files not downloaded`);
    }
    if (run.stoppedBy) {
      connectionNotice(conn.key, run.stoppedBy);
    }
    if (run.done < run.total) throw new Error(`${run.total - run.done}/${run.total} attachments could not be downloaded`);
  }

  /**
   * Upload the files of these items together with whatever is still queued.
   * A file that does not get there stays queued; it never keeps the item's
   * metadata back, and its hash follows once the cloud has it.
   */
  private async uploadFilesOf(
    items: any[], options: { force?: boolean; only?: boolean; unsynced?: boolean } = {},
  ): Promise<{ failed: string[]; stoppedBy?: Error }> {
    if (!this.attachmentSync || !getPref("syncAttachments")) return { failed: [] };
    const conn = this.activeConnection();
    await this.nameFilesUploadedEarlier(conn.key);
    for (const item of items) await PendingUploads.add(conn.key, item.libraryID, item.key);
    if (options.unsynced) await queueUnsyncedFiles(conn);
    const interrupted = `uploading:${conn.key}`;
    await this.replica.store.setMeta(interrupted, true);
    const run = await drainUploads(conn, {
      force: options.force,
      only: options.only ? new Set(items.map(item => `${item.libraryID}:${item.key}`)) : undefined,
    });
    for (const [key, hash] of run.hashes) {
      const colon = key.indexOf(":");
      await this.nameFile(Number(key.slice(0, colon)), key.slice(colon + 1), hash);
    }
    await this.replica.store.setMeta(interrupted, false);
    const finished = run.done + run.noFile + run.tooLarge;
    if (run.cancelled) {
      throw new TransferCancelledError(`Cancelled: ${run.total - finished} of ${run.total} files not uploaded`);
    }
    const failed = run.failures;
    if (run.stoppedBy && run.total > finished + failed.length) {
      failed.push(`${run.total - finished - failed.length} more not tried: ${errorMessage(run.stoppedBy)}`);
    }
    return { failed, stoppedBy: run.stoppedBy };
  }

  /** The content of an item's file is part of the item: other devices fetch it by this hash. */
  private async nameFile(libraryID: number, itemKey: string, hash: string): Promise<void> {
    const lib = libOf(libraryID);
    if (!lib) return;
    const id = refId({ lib, type: "item", key: itemKey });
    const current = (await this.replica.store.get(id))?.f.hash;
    if (current && current !== hash) {
      // A newer version is on its way here; the file still lying here is the old one.
      for (const conn of this.connections) {
        if (await PendingDownloads.queuedHash(conn.key, libraryID, itemKey) === current) return;
      }
    }
    await this.replica.setFileHash(id, hash);
  }

  /** The last run ended between an upload and its entry in the item, e.g. in a power cut. */
  private async nameFilesUploadedEarlier(key: string): Promise<void> {
    if (!await this.replica.store.getMeta(`uploading:${key}`)) return;
    const libraryID = Zotero.Libraries.userLibraryID;
    const local = await FileState.allLocal(libraryID);
    for (const [itemKey, { hash, origin }] of await FileState.allSynced(key, libraryID)) {
      if (origin === "local" && local.get(itemKey)?.hash === hash) await this.nameFile(libraryID, itemKey, hash);
    }
  }

  /** Queue files that were changed outside Zotero, for every connection. */
  private async queueChangedFiles(force?: boolean): Promise<void> {
    try {
      for (const item of await findChangedFiles(force)) {
        for (const conn of this.connections) if (conn.enabled) await PendingUploads.add(conn.key, item.libraryID, item.key);
        await acceptChange(item);
      }
    } catch (err) {
      // Library data does not have to wait for it; the next sync looks again.
      logError("Could not look for changed files", err);
    }
  }

  /**
   * Once per provider: tell the user about files that earlier versions failed
   * to download. Nothing is downloaded, some may be missing on purpose.
   */
  private async reportFilesMissedEarlier(): Promise<void> {
    if (!this.attachmentSync || !getPref("syncAttachments")) return;
    const conn = this.activeConnection();
    const checked = String(Zotero.Prefs.get(MISSING_CHECKED_PREF) || "").split(",").filter(Boolean);
    if (checked.includes(conn.key)) return;
    try {
      const missing = (await listMissingFiles([conn])).filter(f => f.inCloud && f.reason !== "waiting" && f.reason !== "error");
      if (missing.length) {
        transferMonitor.notice(`missing:${conn.key}`, tr("zotcloud-missing-files", { count: missing.length }), true);
      }
    } catch (err) {
      logError("Could not check for missing files, will try at the next sync", err);
      return;
    }
    Zotero.Prefs.set(MISSING_CHECKED_PREF, [...checked, conn.key].join(","));
  }

  /** Attachments whose file is not on this computer, with the reason. Downloads nothing. */
  async listMissingFiles(): Promise<MissingFile[]> {
    await loadLibrary(Zotero.Libraries.userLibraryID);
    return listMissingFiles(this.connections.filter(c => c.enabled));
  }

  /** Download files chosen from listMissingFiles(), by their id. */
  async recoverMissingFiles(ids: string[]): Promise<TransferTotals> {
    transferMonitor.resume(); // explicit user action
    const result = await this.runExclusive(async () => {
      await this.prepare();
      return recoverMissingFiles(this.connections.filter(c => c.enabled), ids);
    });
    if (result.cancelled) {
      throw new TransferCancelledError(`Cancelled: ${result.total - result.done} of ${result.total} files not downloaded`);
    }
    return result;
  }

  /** Files changed both here and on another device. */
  async listFileConflicts(): Promise<FileConflict[]> {
    return FileState.conflicts();
  }

  async resolveFileConflict(id: string, choice: "local" | "remote" | "both"): Promise<void> {
    transferMonitor.resume(); // explicit user action
    await this.runExclusive(async () => {
      await this.prepare();
      const { announce } = await resolveFileConflict(this.connections, id, choice);
      if (!announce) return;
      const file = await FileState.local(announce.libraryID, announce.key);
      if (file) await this.nameFile(announce.libraryID, announce.key, file.hash);
    });
  }

  // --- Initial sync ---

  /**
   * Initial sync for a specific connection (adds provider to an already-syncing library).
   * If connKey is not provided, uses the current active provider.
   */
  async initialSyncForConnection(connKey: string): Promise<void> {
    const conn = this.connections.find(c => c.key === connKey);
    if (!conn) throw new Error(`Connection ${connKey} not found`);

    await this.initialSync(conn);
    transferMonitor.clearNotice(`sync:${connKey}`); // about an earlier attempt, or the folder used before

    // Update connection sync state
    conn.lastSyncedTimestamp = Date.now();
    this.saveConnectionState();
  }

  /**
   * Initial sync — called when connecting a provider for the first time.
   * - Nothing on the cloud: export the full library as the initial snapshot
   * - Otherwise: merge what is there, then send what it does not have
   * Anything but a definite "not found" leaves the folder as it is.
   */
  async initialSync(conn: ProviderConnection | undefined = this.connections[0]): Promise<void> {
    if (!conn) throw new Error("No provider configured");
    // The user is waiting for this one: let a background sync finish first.
    while (this._isSyncing) {
      this.throwIfStopped();
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    this._isSyncing = true;
    transferMonitor.resume(); // explicit user action
    this.stateManager.status = "syncing";
    log("Starting initial sync...");

    try {
      this.activate(conn);
      await this.prepare();
      await this.connect(this.remoteOf(conn));

      this.stateManager.status = this.stateManager.conflictCount > 0 ? "conflict" : "idle";
      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.lastSuccessfulSync = Date.now();
      await this.showConflicts();
      log("Initial sync completed");
    } catch (err) {
      this.stateManager.status = "error";
      logError("Initial sync failed", err);
      throw err;
    } finally {
      this.flushApplyErrors();
      this._isSyncing = false;
    }
  }

  // --- Incremental sync ---

  /**
   * Execute a full incremental sync cycle now.
   * Syncs with ALL connected providers sequentially.
   */
  async syncNow(options: { manual?: boolean; retryFailed?: boolean } = {}): Promise<void> {
    if (this._stopped) return;
    // While a cancelled run is still winding down, resuming would hand it a new token.
    if (options.manual && !this._isSyncing) transferMonitor.resume();
    if (transferMonitor.paused) {
      log("Automatic sync paused by the user, skipping");
      return;
    }

    log(`syncNow called (connections: ${this.connections.length}, provider: ${!!this.provider}, isSyncing: ${this._isSyncing})`);

    if (this.connections.length === 0 && !this.provider) {
      log("No provider configured, skipping sync");
      return;
    }

    if (this._isSyncing) {
      log("Sync already in progress, skipping");
      return;
    }

    this._isSyncing = true;
    this.stateManager.status = "syncing";
    this.resetApplyErrorLog();
    log("Sync started");

    try {
      // The store may have been unlocked elsewhere in Zotero since the start.
      await upgradeSecrets();
      await this.prepare();
      await this.queueChangedFiles(options.manual);

      const failures: string[] = [];
      for (const conn of this.connections) {
        if (!conn.enabled) continue;
        this.activate(conn);
        try {
          log(`Syncing with ${conn.key}...`);
          let stoppedBy: Error | undefined;
          try {
            this.uploadsStoppedBy = undefined;
            await this.syncMetadata(this.remoteOf(conn), options.retryFailed);
            await this.reportFilesMissedEarlier();
          } finally {
            // Files whose metadata has landed do not wait for the rest.
            ({ stoppedBy } = await drainDownloads(this.activeConnection(), options.retryFailed));
          }
          conn.lastSyncedTimestamp = Date.now();
          stoppedBy ||= this.uploadsStoppedBy;
          if (stoppedBy) throw stoppedBy;
          transferMonitor.clearNotice(`sync:${conn.key}`);
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          failures.push(conn.key);
          connectionNotice(conn.key, err);
          logError(`Sync failed for ${conn.key}`, err);
        }
      }

      // What came from a later connection goes to the earlier ones right away.
      for (const conn of this.connections) {
        if (!conn.enabled || failures.includes(conn.key)) continue;
        if (!(await this.replica.store.queuedIds(conn.key)).length) continue;
        this.activate(conn);
        try {
          await this.publishChanges(this.remoteOf(conn));
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          logError(`Could not forward changes to ${conn.key}, will try at the next sync`, err);
        }
      }
      this.saveConnectionState();

      if (failures.length) throw new Error(`Sync incomplete for: ${failures.join(", ")}`);

      await showFileConflicts().catch(err => logError("Could not count file conflicts", err));

      // Update state
      this.stateManager.status = this.stateManager.conflictCount > 0 ? "conflict" : "idle";
      await this.showConflicts();
      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.lastSuccessfulSync = Date.now();
      this.stateManager.pendingChanges = await this.replica.store.pendingCount();

      log("Sync completed successfully");
    } catch (err) {
      if (err instanceof TransferCancelledError) {
        this.stateManager.status = "idle";
        log("Sync cancelled by the user");
      } else {
        this.stateManager.status = "error";
        logError("Sync failed", err);
      }
    } finally {
      transferMonitor.endRun();
      this.flushApplyErrors();
      this._isSyncing = false;
    }
  }

  /**
   * Force a full bidirectional sync: compare the library with everything the
   * cloud has, merge both ways, and store a fresh snapshot. Deletions stay
   * deletions, and changes another connection still waits for stay queued.
   */
  async forceFullSync(): Promise<string> {
    transferMonitor.resume(); // explicit user action
    if (this.connections.length === 0 && !this.provider) {
      throw new Error("No cloud provider connected. Connect a provider in Settings first.");
    }

    if (this._isSyncing) {
      throw new Error("A sync is already in progress — wait for it to finish.");
    }

    this._isSyncing = true;
    this.stateManager.status = "syncing";
    log("Force full sync started — comparing local library with cloud...");

    const em = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const errors: string[] = [];
    let reconciled = 0;

    try {
      await this.prepare();
      await this.replica.scanLibrary();

      for (const conn of this.connections) {
        if (!conn.enabled) continue;
        this.activate(conn);
        try {
          log(`Force syncing with ${conn.key}...`);
          const problems = await this.reconcileWithCloud(this.remoteOf(conn));
          reconciled++;
          conn.lastSyncedTimestamp = Date.now();
          errors.push(...problems.map(p => `${conn.key}: ${p}`));
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          if (this._stopped) throw new TransferCancelledError();
          errors.push(`${conn.key}: ${em(err)}`);
          logError(`Force sync failed for ${conn.key}`, err);
        }
      }
      this.saveConnectionState();

      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = await this.replica.store.pendingCount();
      await this.showConflicts();

      if (reconciled === 0) {
        this.stateManager.status = "error";
        throw new Error(errors.length ? errors.join(" | ") : "force sync did not reach any provider");
      }

      this.stateManager.status = errors.length ? "error" : "idle";
      this.stateManager.lastSuccessfulSync = Date.now();
      const summary = `Force-synced ${reconciled} provider(s)`;
      log("Force full sync completed — " + summary);
      if (errors.length) log("Force sync completed with errors: " + errors.join(" | "));
      return errors.length ? `${summary} (errors: ${errors.join("; ")})` : summary;
    } catch (err) {
      this.actionFailed("Force full sync", err);
      throw err;
    } finally {
      transferMonitor.endRun();
      this._isSyncing = false;
    }
  }

  /** Full comparison with one connection, see forceFullSync(). */
  private async reconcileWithCloud(remote: Remote): Promise<string[]> {
    const lost = () => this.replica.store.getMeta<boolean>(`rebuild:${remote.key}`);
    if (await lost()) {
      try {
        await this.connect(remote);
      } catch (err) {
        if (err instanceof TransferCancelledError || await lost()) throw err; // else: only files are missing, see below
      }
    }
    const manifest = await this.requireManifest(remote);
    const changes = await this.readChanges(remote, manifest, true);
    await this.applyChanges(remote, changes, { ...await this.cloudLog.peers(remote, manifest), restore: true });

    const problems = [...changes.problems];
    // Files, also for items that were already here
    try {
      await this.downloadMissingFiles(false);
    } catch (err) {
      if (err instanceof TransferCancelledError) throw err;
      problems.push(errorMessage(err));
      logError("Attachment download during reconciliation failed", err);
    }

    const { failed } = await this.uploadLibraryFiles();
    if (failed.length) problems.push(`${failed.length} file(s) could not be uploaded: ${failed.slice(0, 3).join("; ")}`);
    const missing = await this.replica.queueMissing(remote.key, changes.incoming);
    log(`${missing} entries are missing or different in the cloud`);
    await this.cloudLog.publish(remote);
    // 0.1.12-rc.1 skips every change older than a snapshot it has seen, also
    // those it has not read yet, so while it is around there are only changes.
    // A file that could not be read may hold changes the snapshot lacks, but it
    // belongs to another device, and those are never removed.
    const itemCount = await this.cloudLog.oldPeersPresent(remote, manifest)
      ? undefined : await this.cloudLog.createSnapshot(remote);
    await this.cloudLog.updateManifest(remote, { itemCount });
    log("Reconciliation complete");
    return problems;
  }

  // --- Operations that can remove cloud files (rules in cloud-plan.ts) ---

  private targets(): CloudTarget[] {
    return this.connections.filter(c => c.enabled);
  }

  /** Reasons why such an operation cannot run now. */
  private blockers(): string[] {
    if (this.connections.length === 0) {
      return ["No cloud provider connected. Connect a provider in Settings first."];
    }
    if (this._isSyncing || transferMonitor.getState().active.length > 0) {
      return ["A sync is already in progress — wait for it to finish."];
    }
    return [];
  }

  /** Pushing an empty library would leave nothing in the cloud but the files. */
  private async emptyLibraryBlocker(): Promise<string[]> {
    const libraryID = Zotero.Libraries.userLibraryID;
    await loadLibrary(libraryID);
    const items = (await Zotero.Items.getAll(libraryID)).filter((i: any) => !i.isFeedItem);
    if (items.length > 0 || Zotero.Collections.getByLibrary(libraryID).length > 0) return [];
    return [
      "Refusing to push: your local library is EMPTY. 'Push local → Cloud' " +
      "would replace everything on the cloud with nothing. " +
      "Use 'Pull Cloud → Local' to restore from cloud, or 'Force full sync' to merge.",
    ];
  }

  private actionFailed(action: string, err: unknown): void {
    if (err instanceof TransferCancelledError) {
      this.stateManager.status = "idle";
      log(`${action} cancelled by the user: ${err.message}`);
    } else {
      this.stateManager.status = "error";
      logError(`${action} failed`, err);
    }
  }

  /** What Push would replace, and which files exist only in the cloud. Changes nothing. */
  async planPush(): Promise<PushPlan> {
    const plan: PushPlan = {
      connections: [],
      replaces: { changelogs: 0, snapshots: 0, itemsOnlyInCloud: [] },
      attachmentsOnlyInCloud: [],
      blockers: [...this.blockers(), ...await this.emptyLibraryBlocker()],
    };
    if (plan.blockers.length) return plan;
    return this.runExclusive(async () => {
      await this.prepare();
      for (const conn of this.connections) if (conn.enabled) await this.cloudLog.readManifest(this.remoteOf(conn)); // repairs a cut-off one
      await this.replica.scanLibrary();
      plan.blockers.push(...this.replica.unreadBlocker());
      if (plan.blockers.length) return plan;
      const here = await localHashes(await Zotero.Items.getAll(Zotero.Libraries.userLibraryID));
      for (const target of this.targets()) {
        const part = await planPushTarget(target, here);
        plan.connections.push(part);
        plan.replaces.changelogs += part.replaces.changelogs;
        plan.replaces.snapshots += part.replaces.snapshots;
        plan.replaces.itemsOnlyInCloud.push(...part.replaces.itemsOnlyInCloud);
        plan.attachmentsOnlyInCloud.push(...part.attachmentsOnlyInCloud);
      }
      return plan;
    });
  }

  /**
   * Make the cloud state equal to the local library. The new state is uploaded
   * and verified before the old one is removed; any failure leaves the old one
   * in place. Files that exist only in the cloud are kept, unless the user
   * approved the list in `plan` (deleteAttachments).
   */
  async pushToCloud(options: { plan?: PushPlan; deleteAttachments?: boolean } = {}): Promise<string> {
    const { plan, deleteAttachments = false } = options;
    if (deleteAttachments && !plan) throw new Error("Files can only be removed from a list the user has seen");
    const blockers = [...this.blockers(), ...await this.emptyLibraryBlocker()];
    if (blockers.length) throw new Error(blockers[0]);
    transferMonitor.resume(); // explicit user action

    return this.destructiveAction("Push to cloud", async (target) => {
      const conn = target as ProviderConnection;
      const approved = plan?.connections.find(c => c.key === conn.key);
      if (plan && !approved) throw new Error("this connection was not in the confirmed list");
      const startedAt = Date.now();
      await this.cloudLog.readManifest(this.remoteOf(conn)); // repairs a cut-off one
      const { content, done } = await this.pushContent(conn);
      const result = await executePush(target, content, transferMonitor.token, {
        fingerprint: approved?.fingerprint,
        deleteAttachments: deleteAttachments ? approved!.attachmentsOnlyInCloud : [],
      });
      await done();
      conn.lastSyncedTimestamp = startedAt;
      await this.forgetSupersededOperations(target);
      return result;
    }, done => `Pushed local library to ${done} provider(s)`);
  }

  /** This library, as a push sends it. `done` is for after the push: other devices can see it now. */
  private async pushContent(conn: ProviderConnection): Promise<{ content: PushContent; done: () => Promise<void> }> {
    await this.replica.scanLibrary();
    // What is left out would be missing in the cloud afterwards.
    const [blocker] = this.replica.unreadBlocker();
    if (blocker) throw new Error(blocker);
    const remote = this.remoteOf(conn);
    let snapshot: PreparedSnapshot | undefined;
    return {
      content: {
        deviceId: this.stateManager.deviceId,
        uploadFiles: async () => (await this.uploadLibraryFiles(true)).failed,
        fileTime: () => this.cloudLog.nextFileTime(remote),
        events: async () => {
          snapshot = await this.cloudLog.prepareSnapshot(remote);
          const manifest = await this.cloudLog.readManifest(remote) || { devices: {}, vectorClock: {} } as CloudManifest;
          return await this.cloudLog.oldPeersPresent(remote, manifest) ? snapshot.events : [];
        },
        snapshot: async () => snapshot!,
        manifest: previous => this.cloudLog.withOwnEntry(
          previous && JSON.parse(JSON.stringify(previous)), snapshot!.meta.vectorClock![this.stateManager.deviceId], snapshot!.itemCount),
      },
      done: async () => {
        // Published by an earlier attempt: the next sync finds out what is in the folder.
        if (!snapshot) return;
        await snapshot.published();
        await this.cloudLog.notePush(remote, await this.cloudLog.readManifest(remote));
        await this.replica.store.setMeta(`emptied:${conn.key}`, false);
        await this.replica.store.setMeta(`joined:${conn.key}`, true);
        await this.replica.store.setMeta(`rebuild:${conn.key}`, false);
      },
    };
  }

  /** Run a push, cleanup or delete on every connection and report exactly what happened. */
  private async destructiveAction(
    action: string, run: (target: CloudTarget) => Promise<RemovalResult>, summarize: (done: number) => string,
    targets = this.targets(),
  ): Promise<string> {
    this._isSyncing = true;
    this.stateManager.status = "syncing";
    log(`${action} started`);
    const errors: string[] = [];
    let done = 0;
    try {
      await this.prepare();
      for (const target of targets) {
        this.provider = target.provider;
        this._activeCloudFolder = target.cloudFolder;
        this.attachmentSync = target.attachmentSync;
        try {
          const { failed } = await run(target);
          done++;
          if (failed.length) {
            errors.push(`${target.key}: ${failed.length} old file(s) could not be removed: ` +
              failed.slice(0, 3).map(f => `${f.path}: ${f.error}`).join("; "));
          }
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          errors.push(`${target.key}: ${errorMessage(err)}`);
          logError(`${action} failed for ${target.key}`, err);
        }
      }
      if (done === 0) throw new Error(errors.join(" | ") || "no enabled connection");
      this.stateManager.status = errors.length ? "error" : "idle";
      if (!errors.length) this.stateManager.lastSuccessfulSync = Date.now();
      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = await this.replica.store.pendingCount();
      const summary = summarize(done);
      log(`${action} completed — ${summary}`);
      return errors.length ? `${summary} (errors: ${errors.join("; ")})` : summary;
    } catch (err) {
      this.actionFailed(action, err);
      throw err;
    } finally {
      this.saveConnectionState();
      transferMonitor.endRun();
      this._isSyncing = false;
      await this.showInterruptedOperations();
    }
  }

  // --- Cleanup of files that no item uses ---

  private async planRemoval(plan: (target: CloudTarget) => ReturnType<typeof planCleanupTarget>, targets: CloudTarget[]): Promise<RemovalPlan> {
    const blockers = this.blockers();
    if (blockers.length) return { connections: [], blockers };
    return this.runExclusive(async () => {
      await this.prepare();
      const connections = [];
      for (const target of targets) connections.push(await plan(target));
      return { connections, blockers: connections.flatMap(c => c.blockers || []) };
    });
  }

  /** Files of erased items and replaced versions that are still in the cloud. Changes nothing. */
  async planCloudCleanup(): Promise<RemovalPlan> {
    return this.planRemoval(planCleanupTarget, this.targets());
  }

  /** Remove exactly the files in `plan`, if the cloud is still as it was when the plan was made. */
  async executeCloudCleanup(plan: RemovalPlan): Promise<string> {
    return this.executeRemovalPlan("cleanup", plan, this.targets());
  }

  /** What "Delete cloud data" would remove. Changes nothing. */
  async planDeleteCloudData(): Promise<RemovalPlan> {
    return this.planRemoval(planDeleteTarget, this.connections);
  }

  private async executeRemovalPlan(kind: "cleanup" | "delete", plan: RemovalPlan, targets: CloudTarget[]): Promise<string> {
    const blocker = this.blockers()[0] || plan.blockers[0];
    if (blocker) throw new Error(blocker);
    transferMonitor.resume(); // explicit user action
    let removed = 0;
    let waiting = "";
    return this.destructiveAction(kind === "delete" ? "Delete cloud data" : "Cloud cleanup", async (target) => {
      const part = plan.connections.find(c => c.key === target.key);
      if (!part) throw new Error("this connection was not in the confirmed list");
      const result = await executeRemoval(kind, target, part, transferMonitor.token);
      removed += result.removed.length;
      if (result.marked) {
        waiting = `. ${result.marked.files} file(s) are marked and can be removed from ${result.marked.until.slice(0, 10)} on, if nothing uses them again`;
      }
      if (kind === "cleanup" && result.failed.length === 0) await this.forgetSupersededOperations(target, "cleanup");
      if (kind === "delete" && result.failed.length === 0) {
        // Later syncs send new changes only; Push or connecting again send everything.
        await this.replica.init();
        await this.replica.store.forgetConnection(target.key);
        await this.replica.store.setMeta(`emptied:${target.key}`, true);
        await this.replica.store.setMeta(`joined:${target.key}`, true);
        (target as ProviderConnection).lastSyncedTimestamp = Date.now();
        await PendingUploads.forgetConnection(target.key);
        await PendingDownloads.forgetProvider(target.key);
        await target.attachmentSync.manifests.forget();
        await this.forgetSupersededOperations(target);
      }
      return result;
    }, () => `Removed ${removed} file(s) from the cloud${waiting}`, targets);
  }

  // --- Interrupted operations ---

  /** Push, cleanup or delete operations that did not reach their end. */
  async listInterruptedOperations(): Promise<Operation[]> {
    return OperationJournal.interrupted();
  }

  private targetOf(op: Operation): CloudTarget {
    const target = this.connections.find(c => c.key === op.connection);
    if (!target) throw new Error(`Not connected: ${op.connection}`);
    return target;
  }

  /**
   * Finish an interrupted push: upload what is missing and publish. Never
   * removes anything; that needs a new plan and a new confirmation (planPush,
   * planCloudCleanup, planDeleteCloudData).
   */
  async resumeOperation(op: Operation): Promise<string> {
    if (op.kind !== "push") {
      throw new Error("Nothing was removed: other computers may use these files by now. " +
        `Start "${op.kind === "delete" ? "Delete cloud data" : "Cloud cleanup"}" again to see and confirm the present list.`);
    }
    const target = this.targetOf(op);
    const blocker = [...this.blockers(), ...await this.emptyLibraryBlocker()][0];
    if (blocker) throw new Error(blocker);
    transferMonitor.resume(); // explicit user action
    return this.destructiveAction("Resume push", async () => {
      const conn = target as ProviderConnection;
      const startedAt = Date.now();
      const { content, done } = await this.pushContent(conn);
      await resumePush(target, op, content, transferMonitor.token);
      await done();
      conn.lastSyncedTimestamp = startedAt;
      return { removed: [], failed: [] };
    }, () => "The interrupted push is complete. Nothing was removed; Push again to review and remove the older data", [target]);
  }

  /** Exactly what abandoning would remove. Changes nothing. */
  async planAbandonOperation(op: Operation): Promise<AbandonPlan> {
    return this.runExclusive(async () => {
      await this.prepare();
      return planAbandon(this.targetOf(op), op);
    });
  }

  /**
   * Forget the operation. Removes only the files listed in `plan`, if nothing
   * refers to them by now; without a plan it removes nothing.
   */
  async abandonOperation(op: Operation, plan?: AbandonPlan): Promise<{ removed: string[]; kept: string[] }> {
    const result = await this.runExclusive(async () => {
      await this.prepare();
      return abandonOperation(this.targetOf(op), op, plan?.remove || []);
    });
    await this.showInterruptedOperations();
    return result;
  }

  /** A later push or delete has covered everything an older operation left. */
  private async forgetSupersededOperations(target: CloudTarget, only?: Operation["kind"]): Promise<void> {
    for (const op of await OperationJournal.interrupted()) {
      if (only && op.kind !== only) continue;
      if (op.connection === target.key && op.data.folder === normalizeCloudFolder(target.cloudFolder)) await OperationJournal.finish(op);
    }
  }

  private async showInterruptedOperations(): Promise<void> {
    try {
      const open = await OperationJournal.interrupted();
      if (open.length) {
        transferMonitor.notice("interrupted", tr("zotcloud-interrupted-operation", {
          connections: Array.from(new Set(open.map(op => op.connection))).join(", "),
        }));
      } else transferMonitor.clearNotice("interrupted");
    } catch (err) {
      logError("Could not read the operation journal", err);
    }
  }

  /**
   * Erase attachment items that are missing their itemAttachments row. Such
   * "bare" attachments were created by an older build that didn't serialize
   * linkMode, and Zotero can't repair them in place: its save only INSERTs the
   * itemAttachments row when the item is NEW — an existing bare item silently
   * UPDATEs zero rows. Erasing them lets a subsequent pull recreate them fresh
   * (which also re-downloads their files). Returns the number erased.
   */
  async eraseBrokenAttachments(): Promise<number> {
    const libraryID = Zotero.Libraries.userLibraryID;
    await loadLibrary(libraryID);
    let rows: Array<{ itemID: number }> = [];
    try {
      rows = await Zotero.DB.queryAsync(
        "SELECT i.itemID AS itemID FROM items i " +
          "JOIN itemTypes it ON it.itemTypeID = i.itemTypeID " +
          "LEFT JOIN itemAttachments ia ON ia.itemID = i.itemID " +
          "WHERE i.libraryID = ? AND it.typeName = 'attachment' AND ia.itemID IS NULL",
        libraryID,
      );
    } catch (err) {
      logError("eraseBrokenAttachments: query failed", err);
      return 0;
    }
    let erased = 0;
    for (const row of rows) {
      try {
        const item = Zotero.Items.get(row.itemID);
        if (item) {
          await item.eraseTx({ skipNotifier: true });
          erased++;
        }
      } catch (err) {
        logError(`eraseBrokenAttachments: erase failed for item ${row.itemID}`, err);
      }
    }
    if (erased > 0) log(`Erased ${erased} broken (row-less) attachment item(s)`);
    return erased;
  }

  /**
   * Pull from cloud to local Zotero, overwriting local data with cloud state.
   * Does NOT delete local items that aren't on cloud — only adds/updates from
   * cloud. Local values that are overwritten can be restored, see
   * listConflicts({ resolved: true }).
   */
  async pullFromCloud(): Promise<string> {
    transferMonitor.resume(); // explicit user action
    if (this.connections.length === 0 && !this.provider) {
      throw new Error("No cloud provider connected. Connect a provider in Settings first.");
    }
    if (this._isSyncing) throw new Error("A sync is already in progress");

    this._isSyncing = true;
    this.stateManager.status = "syncing";
    this.resetApplyErrorLog();
    log("Pull from cloud: applying cloud state to local library...");

    const errors: string[] = [];
    const summaries: string[] = [];

    try {
      await this.prepare();
      await this.replica.scanLibrary();

      for (const conn of this.connections) {
        if (!conn.enabled) continue;
        this.activate(conn);
        try {
          summaries.push(`${conn.key}: ${await this.pullEverything(this.remoteOf(conn))}`);
          conn.lastSyncedTimestamp = Date.now();
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          errors.push(`${conn.key}: ${errorMessage(err)}`);
          logError(`Pull from cloud failed for ${conn.key}`, err);
        }
      }
      this.saveConnectionState();

      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = await this.replica.store.pendingCount();
      if (errors.length || !summaries.length) {
        throw new Error(errors.join(" | ") || "nothing found on cloud to pull");
      }

      this.stateManager.status = "idle";
      this.stateManager.lastSuccessfulSync = Date.now();
      await this.showConflicts();
      const summary = `Pulled ${summaries.join("; ")}`;
      log("Pull from cloud completed — " + summary);
      return summary;
    } catch (err) {
      this.actionFailed("Pull from cloud", err);
      throw err;
    } finally {
      transferMonitor.endRun();
      this.flushApplyErrors();
      this._isSyncing = false;
    }
  }

  /** The cloud's version of everything replaces the local one, see pullFromCloud(). */
  private async pullEverything(remote: Remote): Promise<string> {
    const manifest = await this.requireManifest(remote);
    const changes = await this.readChanges(remote, manifest, true, true);
    if (!changes.incoming.size) throw new Error(changes.problems.join(" | ") || "cloud has no recoverable data");
    const { applied, failed } = await this.applyChanges(remote, changes, {
      ...await this.cloudLog.peers(remote, manifest), cloudWins: true,
    });
    // Pull restores everything the cloud has, also files removed here before.
    try {
      await this.downloadMissingFiles(true);
    } catch (err) {
      if (err instanceof TransferCancelledError) throw err;
      changes.problems.push(errorMessage(err));
    }
    if (failed.length) changes.problems.push(`${failed.length} entries could not be applied`);
    if (changes.problems.length) throw new Error(changes.problems.join(" | "));
    return `${applied} entries`;
  }

  private static _applyErrors: string[] = [];

  /** Buffer an apply failure (written to disk + a pref by flushApplyErrors). */
  private recordApplyError(text: string): void {
    if (SyncEngine._applyErrors.length < 200) SyncEngine._applyErrors.push(text);
  }

  /** Clear the apply-error buffer at the start of a run. */
  private resetApplyErrorLog(): void {
    SyncEngine._applyErrors = [];
  }

  /**
   * Write the buffered apply errors so the actual cause is readable offline:
   * a file (overwrite mode — always creates) AND a pref (a short sample), since
   * IOUtils append-mode fails on a missing file and a pref is guaranteed.
   */
  private flushApplyErrors(): void {
    const errs = SyncEngine._applyErrors;
    try {
      const path = PathUtils.join(Zotero.DataDirectory.dir, "zotcloud-apply-errors.log");
      IOUtils.write(path, new TextEncoder().encode(errs.join("\n") + "\n")).catch(() => {});
    } catch { /* ignore */ }
    try {
      Zotero.Prefs.set("extensions.zotcloud._applyErrorsSample", errs.slice(0, 3).join(" ||| ").slice(0, 900));
      Zotero.Prefs.set("extensions.zotcloud._applyErrorsCount", errs.length);
    } catch { /* ignore */ }
  }

  /**
   * Remove ZotCloud's own files from all connections; other files in the folder
   * stay. Throws if anything is left. The local library is not changed.
   */
  async deleteAllCloudData(plan?: RemovalPlan): Promise<string> {
    const blocker = this.blockers()[0];
    if (blocker) throw new Error(blocker);
    this.stopPeriodicSync();
    try {
      const summary = await this.executeRemovalPlan(
        "delete", plan || await this.planDeleteCloudData(), this.connections);
      if (/\(errors: /.test(summary)) throw new Error(summary);
      this.stateManager.lastSyncTimestamp = 0;
      this.stateManager.lastSuccessfulSync = 0;
      return summary;
    } finally {
      if (this.connections.length > 0 && !this._stopped) this.startPeriodicSync();
    }
  }

  // --- Initial sync helpers ---

  /** Until this has succeeded once, every sync starts here again. */
  private async connect(remote: Remote): Promise<void> {
    const manifest = await this.cloudLog.readManifest(remote);
    const existing = manifest || await this.cloudLog.hasData(remote);
    await this.replica.store.setMeta(`joined:${remote.key}`, false);
    if (existing) {
      await this.joinExistingSync(remote, manifest || { devices: {}, vectorClock: {} } as CloudManifest);
    } else {
      await this.firstDeviceSetup(remote);
    }
    await this.cloudLog.notePush(remote, manifest);
    await this.replica.store.setMeta(`emptied:${remote.key}`, false);
    await this.replica.store.setMeta(`rebuild:${remote.key}`, false);
  }

  /** First device: create cloud structure and export full library */
  private async firstDeviceSetup(remote: Remote): Promise<void> {
    log("First device setup — creating cloud structure");
    for (const dir of ["", "/changelog", `/changelog/${this.stateManager.deviceId}`, "/attachments", "/snapshots"]) {
      await remote.provider.mkdir(remote.folder + dir);
    }
    await this.replica.store.forgetConnection(remote.key);
    await this.replica.scanLibrary();
    if (this.attachmentSync) await forgetFilesOfOtherFolder(this.activeConnection());
    await this.uploadLibraryFiles();
    // A snapshot has everything; writing the same into the change log too would
    // only make it be read twice.
    const itemCount = await this.cloudLog.createSnapshot(remote);
    await this.cloudLog.updateManifest(remote, { create: true, itemCount });
    await this.replica.store.setMeta(`joined:${remote.key}`, true);
    log(`First device setup complete: ${itemCount} entries`);
  }

  /** Join existing sync: merge what is there, then send what it does not have. */
  private async joinExistingSync(remote: Remote, manifest: CloudManifest): Promise<void> {
    log(`Joining existing sync (${Object.keys(manifest.devices).length} devices)`);
    await this.replica.store.forgetConnection(remote.key);
    await this.replica.scanLibrary();
    const changes = await this.readChanges(remote, manifest, true);
    const { failed } = await this.applyChanges(remote, changes, {
      ...await this.cloudLog.peers(remote, manifest), joining: true,
      rebuild: await this.replica.store.getMeta(`rebuild:${remote.key}`),
    });
    if (changes.incomplete) throw new Error(changes.problems.join(" | "));

    // A failed download stays queued and is reported, but must not keep this
    // device from registering.
    let problem: unknown = changes.problems.length ? new Error(changes.problems.join(" | ")) : null;
    try {
      await this.downloadMissingFiles(false);
    } catch (err) {
      problem ||= err;
    }
    try {
      if (this.attachmentSync) await forgetFilesOfOtherFolder(this.activeConnection());
    } catch (err) {
      problem ||= err;
    }

    await this.replica.queueMissing(remote.key, changes.incoming);
    await this.uploadChangedFiles(remote, true);
    await this.cloudLog.publish(remote, { create: true });
    await this.cloudLog.updateManifest(remote, { create: true });
    await this.replica.store.setMeta(`joined:${remote.key}`, true);
    await this.replica.store.setMeta(`rebuild:${remote.key}`, false);
    if (problem) throw problem;
    log(`Joined existing sync successfully${failed.length ? `, ${failed.length} entries will be tried again` : ""}`);
  }

  // --- Metadata of one connection ---

  /** Without manifest.json this is not (or no longer) a ZotCloud folder: change nothing. */
  private async requireManifest(remote: Remote): Promise<CloudManifest> {
    const manifest = await this.cloudLog.readManifest(remote);
    if (manifest) return manifest;
    throw new Error(`${remote.folder}/manifest.json does not exist. Nothing was changed. ` +
      "If the cloud data was deleted on purpose, connect again or use Push local → Cloud");
  }

  private async syncMetadata(remote: Remote, retryFailed = false): Promise<void> {
    if (!await this.replica.store.getMeta(`joined:${remote.key}`)) return this.connect(remote);
    const { store } = this.replica;
    if (await store.getMeta(`emptied:${remote.key}`)) {
      // The user deleted the cloud data here: only what is new goes there again.
      if (!await this.cloudLog.readManifest(remote)) {
        if ((await store.queuedIds(remote.key)).length) await this.publishChanges(remote, retryFailed, { create: true });
        return;
      }
      await store.setMeta(`emptied:${remote.key}`, false);
    }
    const manifest = await this.requireManifest(remote);
    const replaced = await this.cloudLog.wasReplaced(remote, manifest);
    const changes = await this.readChanges(remote, manifest, replaced);
    await this.applyChanges(remote, changes, { ...await this.cloudLog.peers(remote, manifest) });
    if (replaced && !changes.incomplete) {
      const missing = await this.replica.queueMissing(remote.key, changes.incoming);
      await this.cloudLog.notePush(remote, manifest);
      log(`${remote.key} was replaced by another device; ${missing} entries it did not have are sent again`);
    }
    // Unreadable files of another device are no reason to keep local changes back.
    const sent = await this.publishChanges(remote, retryFailed);
    if (!sent && await this.cloudLog.needsOwnEntry(remote, manifest)) await this.cloudLog.updateManifest(remote);
    await this.cloudLog.compactIfNeeded(remote, manifest);
    if (changes.problems.length) throw new Error(changes.problems.join(" | "));
  }

  private async applyChanges(
    remote: Remote, changes: CloudChanges, options: ApplyOptions,
  ): Promise<{ applied: number; failed: string[] }> {
    const report = await this.replica.apply(remote.key, changes.incoming, options);
    await this.replica.store.markApplied(remote.key, changes.files);
    this.stateManager.mergeClock(changes.clock);
    const retried = await this.replica.retryWaiting();
    const failed = [...new Set([...report.failed, ...retried.failed])];
    for (const text of failed) this.recordApplyError(text);
    if (failed.length) {
      transferMonitor.notice("apply", `${failed.length} entries from the cloud could not be saved in Zotero; they are kept and tried again at every sync`);
    } else {
      transferMonitor.clearNotice("apply");
    }
    if (report.applied) log(`Applied ${report.applied} remote entries from ${remote.key}`);
    return { applied: report.applied, failed };
  }

  /**
   * Files first, so that the published change can name their hash. The change
   * goes out also when a file does not: failed or cancelled, it stays queued.
   */
  private async publishChanges(remote: Remote, retryFailed = false, options: { create?: boolean } = {}): Promise<number> {
    let problem: unknown = null;
    try {
      await this.uploadChangedFiles(remote, retryFailed);
    } catch (err) {
      problem = err;
    }
    this.throwIfStopped();
    const sent = await this.cloudLog.publish(remote, options);
    if (problem) throw problem;
    return sent;
  }

  /** Upload the files of attachments this connection is about to be told about. */
  private async uploadChangedFiles(remote: Remote, retryFailed: boolean): Promise<void> {
    const items: any[] = [], erased: string[] = [];
    const pending = await this.replica.store.pending(remote.key);
    await loadLibraries(pending.map(({ id }) => libraryIDOf(parseRef(id).lib)));
    for (const { id, state } of pending) {
      const { lib, type, key } = parseRef(id);
      if (type !== "item") continue;
      const libraryID = libraryIDOf(lib);
      const item = libraryID !== null && Zotero.Items.getByLibraryAndKey(libraryID, key);
      // Erased or in the Trash: their files stay in the cloud, marked.
      if (state.f.deleted && (!item || item.deleted)) erased.push(key);
      if (item && this.hasOwnFile(item) && !state.f.deleted) items.push(item);
    }
    try {
      if (erased.length) await this.attachmentSync?.markRemoved(erased);
    } catch (err) {
      logError("Could not mark the files of erased items in the cloud; they stay there", err);
    }
    this.uploadsStoppedBy = (await this.uploadFilesOf(items, { force: retryFailed, unsynced: true })).stoppedBy;
  }

  private hasOwnFile(item: any): boolean {
    return item.isAttachment() && item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_URL;
  }

  private async uploadLibraryFiles(only = false): Promise<{ failed: string[] }> {
    const items = activeLibraryItems(await Zotero.Items.getAll(Zotero.Libraries.userLibraryID));
    return this.uploadFilesOf(items.filter(item => this.hasOwnFile(item)), { force: true, only });
  }

  // --- Multi-provider state management ---

  /** Save connection state to prefs (for restore on restart) */
  saveConnectionState(): void {
    const configs: ProviderConnectionConfig[] = this.connections.map(c => ({
      key: c.key,
      type: c.key, // key matches provider type
      cloudFolder: c.cloudFolder,
      lastSyncedTimestamp: c.lastSyncedTimestamp,
      enabled: c.enabled,
    }));
    // Connections not restored (yet, or because it failed) stay saved.
    configs.push(...SyncEngine.savedConfigs().filter(s => !configs.some(c => c.key === s.key)));
    Zotero.Prefs.set("extensions.zotcloud.providers", JSON.stringify(configs));

    // Also update legacy single-provider pref for backward compat
    if (configs.length > 0) {
      Zotero.Prefs.set("extensions.zotcloud.provider", configs[0].key);
    }
  }

  private static savedConfigs(): ProviderConnectionConfig[] {
    try {
      const saved = JSON.parse(Zotero.Prefs.get("extensions.zotcloud.providers") as string);
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  }

  /** Load saved connection configs (used by hooks.ts to restore providers) */
  static loadConnectionConfigs(): ProviderConnectionConfig[] {
    try {
      const json = getPref("providers");
      if (json) {
        const configs = JSON.parse(json) as ProviderConnectionConfig[];
        if (Array.isArray(configs) && configs.length > 0) {
          return configs;
        }
      }
    } catch { /* parse error */ }

    // Migrate from legacy single-provider pref
    const legacy = getPref("provider");
    if (legacy) {
      const cloudFolder =
        getPref("cloudFolderPath") || "/ZotCloud";
      return [{
        key: legacy,
        type: legacy,
        cloudFolder,
        lastSyncedTimestamp: 0,
        enabled: true,
      }];
    }

    return [];
  }

  // --- Utilities ---

  private getCloudFolder(): string {
    // Multi-provider: use the active connection's cloud folder
    if (this._activeCloudFolder) return this._activeCloudFolder;
    return (
      getPref("cloudFolderPath") ||
      "/ZotCloud"
    );
  }

  private decodeBuffer(data: ArrayBuffer): string {
    return new TextDecoder().decode(data);
  }
}
