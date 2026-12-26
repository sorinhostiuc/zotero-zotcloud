import { CloudManifest, ConflictChoice, ConflictRecord } from "./types";
import { StateManager } from "./state-manager";
import { CloudChanges, CloudLog, Remote } from "./cloud-log";
import { libOf, libraryIDOf, parseRef, refId } from "./entity";
import { ApplyOptions, Replica } from "./replica";
import { QueueManager } from "./queue-manager";
import { AttachmentSync, DownloadJob } from "./attachment-sync";
import { PendingDownload, PendingDownloads } from "./pending-downloads";
import { TransferCancelledError, transferMonitor } from "./transfer-monitor";
import { activeLibraryItems } from "./snapshot";
import { CloudProvider } from "../providers/provider";
import { Encryption } from "../crypto/encryption";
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
  provider: CloudProvider;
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
  private queueManager: QueueManager;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private debouncedSync: () => void;
  private _isSyncing = false;
  private _stopped = false;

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
    this.queueManager = new QueueManager();

    const debounceMs = getPref("syncDebounceMs") || 30000;
    this.debouncedSync = debounce(() => this.syncNow(), debounceMs);
  }

  // --- Provider management ---

  /** Add a provider connection. If key already exists, replaces it. */
  addProvider(key: string, provider: CloudProvider, cloudFolder?: string): void {
    const folder = cloudFolder ||
      getPref("cloudFolderPath") ||
      "/ZotCloud";

    // Remove existing connection with same key
    this.connections = this.connections.filter(c => c.key !== key);

    const conn: ProviderConnection = {
      key,
      provider,
      cloudFolder: folder,
      attachmentSync: new AttachmentSync(provider, this.stateManager, folder),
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
      transferMonitor.notice("conflicts", `${count} conflict(s): changed here and on another device. Your local version was kept, the other one is stored`);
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
    this.queueManager.stop();
    transferMonitor.token.cancel();
    for (const conn of this.connections) sealProvider(conn.provider);
    sealProvider(this.provider);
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

  /** Show stored failures of the connected providers in the indicator. */
  async showPendingFailures(): Promise<void> {
    const failed = (await PendingDownloads.withErrors())
      .filter(entry => this.connections.some(c => c.key === entry.provider));
    const keys = new Set(failed.map(entry => AttachmentSync.downloadKey(entry.itemKey)));
    for (const { key } of transferMonitor.getState().failures) {
      if (key.startsWith(AttachmentSync.downloadKey("")) && !keys.has(key)) {
        transferMonitor.clearFailure(key);
      }
    }
    for (const entry of failed) {
      const item = Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey) as any;
      const name = item?.getDisplayTitle?.() || entry.itemKey;
      transferMonitor.setFailure(AttachmentSync.downloadKey(entry.itemKey), `${name}: ${entry.lastError}`);
    }
  }

  /**
   * Download the active provider's queued files. Files that fail stay queued
   * and are retried later with growing delays; `force` retries them now.
   */
  private async drainDownloads(force = false): Promise<{ failed: number; total: number; stoppedBy?: Error }> {
    if (!this.attachmentSync || !getPref("syncAttachments")) {
      return { failed: 0, total: 0 };
    }

    const jobs: Array<DownloadJob & { entry: PendingDownload }> = [];
    for (const entry of await PendingDownloads.due(this.activeKey(), force)) {
      const item = Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey) as any;
      if (item && item.isAttachment()) jobs.push({ item, hash: entry.hash, entry });
      else {
        await PendingDownloads.remove(entry); // deleted meanwhile
        transferMonitor.clearFailure(AttachmentSync.downloadKey(entry.itemKey));
      }
    }
    if (jobs.length === 0) return { failed: 0, total: 0 };

    const summary = await this.attachmentSync.downloadAll(jobs, async (job, outcome) => {
      const { entry } = job as DownloadJob & { entry: PendingDownload };
      if (outcome instanceof Error) await PendingDownloads.postpone(entry, errorMessage(outcome));
      else if (outcome === "unavailable") await PendingDownloads.postpone(entry, null);
      else await PendingDownloads.remove(entry);
    });
    return { failed: summary.failed, total: jobs.length, stoppedBy: summary.stoppedBy };
  }

  /** Queue every file the cloud manifest lists that is missing locally. */
  private async queueMissingFiles(files: Record<string, any>): Promise<void> {
    const libraryID = Zotero.Libraries.userLibraryID;
    // An edited file leaves its older versions in the manifest; keep the newest.
    const newest = new Map<string, string>();
    for (const [hash, file] of Object.entries(files)) {
      const owners = new Set<string>([...(file.itemKeys || []), ...(file.itemKey ? [file.itemKey] : [])]);
      for (const key of owners) {
        const other = newest.get(key);
        if (!other || (file.uploadedAt || "") >= (files[other].uploadedAt || "")) newest.set(key, hash);
      }
    }
    for (const [itemKey, hash] of newest) {
      const item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey) as any;
      if (!item || !item.isAttachment()) continue;
      if (item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE) continue;
      try {
        const filePath = await item.getFilePathAsync();
        if (filePath && await IOUtils.exists(filePath)) continue;
      } catch { /* no local file */ }
      // A queued version the cloud still has comes from the item itself: trust it.
      const queued = await PendingDownloads.queuedHash(this.activeKey(), libraryID, itemKey);
      if (queued && files[queued]) continue;
      await PendingDownloads.add(this.activeKey(), libraryID, itemKey, hash);
    }
  }

  /** Queue and download now. A cancelled download stays queued and is not an error. */
  private async downloadMissingFiles(files: Record<string, any>): Promise<void> {
    await this.queueMissingFiles(files);
    const { failed, total, stoppedBy } = await this.drainDownloads(true);
    if (stoppedBy) {
      transferMonitor.notice(`sync:${this.activeKey()}`, `${this.activeKey()}: ${errorMessage(stoppedBy)}`);
    }
    if (failed > 0) throw new Error(`${failed}/${total} attachments could not be downloaded`);
  }

  /** The cloud may hold the only copy of a file that is still waiting here. */
  private async refuseToEraseUndownloadedFiles(): Promise<void> {
    let waiting = 0;
    for (const conn of this.connections) {
      if (!conn.enabled) continue;
      this.provider = conn.provider;
      this._activeCloudFolder = conn.cloudFolder;
      this.attachmentSync = conn.attachmentSync;
      await this.queueFilesMissedEarlier();
      for (const entry of await PendingDownloads.due(conn.key, true)) {
        const notInCloud = entry.lastError === null ? entry.attempts > 0 : isNotFoundError(new Error(entry.lastError));
        if (!notInCloud && Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey)) waiting++;
      }
    }
    if (waiting > 0) {
      throw new Error(
        `Refusing to push: ${waiting} file(s) have not been downloaded from the cloud yet and would be deleted there. ` +
        "Open Tools > ZotCloud - Transfer Progress and use Sync now or Retry failed first.",
      );
    }
  }

  /**
   * Once per provider: find files that earlier versions failed to download.
   * They never retried them, and a normal sync does not look for them.
   */
  private async queueFilesMissedEarlier(): Promise<void> {
    if (!this.provider || !getPref("syncAttachments")) return;
    const checked = String(Zotero.Prefs.get(MISSING_CHECKED_PREF) || "").split(",").filter(Boolean);
    if (checked.includes(this.activeKey())) return;
    try {
      const data = await this.provider.download(`${this.getCloudFolder()}/attachments/_manifest.json`);
      await this.queueMissingFiles(JSON.parse(this.decodeBuffer(data)).files || {});
    } catch (err) {
      if (!isNotFoundError(err)) {
        logError("Could not check for missing files, will try at the next sync", err);
        return;
      }
    }
    Zotero.Prefs.set(MISSING_CHECKED_PREF, [...checked, this.activeKey()].join(","));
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
      await this.replica.init();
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
      await this.replica.init();
      await this.replica.settled();

      const failures: string[] = [];
      for (const conn of this.connections) {
        if (!conn.enabled) continue;
        this.activate(conn);
        try {
          log(`Syncing with ${conn.key}...`);
          let stoppedBy: Error | undefined;
          try {
            await this.syncMetadata(this.remoteOf(conn));
            await this.queueFilesMissedEarlier();
          } finally {
            // Files whose metadata has landed do not wait for the rest.
            ({ stoppedBy } = await this.drainDownloads(options.retryFailed));
          }
          conn.lastSyncedTimestamp = Date.now();
          if (stoppedBy) throw stoppedBy;
          transferMonitor.clearNotice(`sync:${conn.key}`);
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          failures.push(conn.key);
          transferMonitor.notice(`sync:${conn.key}`, `${conn.key}: ${errorMessage(err)}`);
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
      await this.replica.init();
      await this.replica.scanLibrary();

      for (const conn of this.connections) {
        if (!conn.enabled) continue;
        this.activate(conn);
        try {
          log(`Force syncing with ${conn.key}...`);
          await this.reconcileWithCloud(this.remoteOf(conn));
          reconciled++;
          conn.lastSyncedTimestamp = Date.now();
        } catch (err) {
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

      this.stateManager.status = "idle";
      this.stateManager.lastSuccessfulSync = Date.now();
      const summary = `Force-synced ${reconciled} provider(s)`;
      log("Force full sync completed — " + summary);
      if (errors.length) log("Force sync completed with errors: " + errors.join(" | "));
      return errors.length ? `${summary} (errors: ${errors.join("; ")})` : summary;
    } catch (err) {
      this.stateManager.status = "error";
      logError("Force full sync failed", err);
      throw err;
    } finally {
      this._isSyncing = false;
    }
  }

  /** Full comparison with one connection, see forceFullSync(). */
  private async reconcileWithCloud(remote: Remote): Promise<void> {
    const manifest = await this.requireManifest(remote);
    const changes = await this.cloudLog.read(remote, manifest, true);
    await this.applyChanges(remote, changes, { legacyPeers: this.cloudLog.hasOldPeers(manifest), restore: true });

    // Download missing files, also for items that were already here
    try {
      const data = await remote.provider.download(`${remote.folder}/attachments/_manifest.json`);
      await this.downloadMissingFiles(JSON.parse(this.decodeBuffer(data)).files || {});
    } catch (err) {
      if (!isNotFoundError(err)) logError("Attachment download during reconciliation failed (non-fatal)", err);
    }

    await this.uploadLibraryFiles();
    const missing = await this.replica.queueMissing(remote.key, changes.incoming);
    log(`${missing} entries are missing or different in the cloud`);
    await this.cloudLog.publish(remote);
    // A file that could not be read may hold changes the snapshot lacks, but it
    // belongs to another device, and those are never removed.
    const itemCount = await this.cloudLog.createSnapshot(remote);
    await this.cloudLog.updateManifest(remote, { itemCount });
    if (changes.problems.length) throw new Error(changes.problems.join(" | "));
    log("Reconciliation complete");
  }

  /**
   * Push local Zotero library to cloud, overwriting cloud data.
   * Wipes cloud changelogs/snapshots and re-uploads everything from local.
   */
  async pushToCloud(): Promise<string> {
    transferMonitor.resume(); // explicit user action
    if (this.connections.length === 0 && !this.provider) {
      throw new Error("No cloud provider connected. Connect a provider in Settings first.");
    }
    if (this._isSyncing) {
      throw new Error("A sync is already in progress — wait for it to finish.");
    }

    // SAFETY GUARD: "Push local → Cloud" deletes the entire cloud folder and
    // replaces it with the local library. Pushing an EMPTY local library would
    // wipe all cloud data (attachments included). Refuse it and point the user
    // to the safe alternatives. (To intentionally clear the cloud, use
    // "Delete cloud data".)
    const guardLibraryID = Zotero.Libraries.userLibraryID;
    const guardItems = await Zotero.Items.getAll(guardLibraryID);
    const guardItemCount = guardItems.filter((i: any) => !i.isFeedItem).length;
    const guardCollectionCount = Zotero.Collections.getByLibrary(guardLibraryID).length;
    if (guardItemCount === 0 && guardCollectionCount === 0) {
      throw new Error(
        "Refusing to push: your local library is EMPTY. 'Push local → Cloud' " +
        "would delete everything on the cloud and replace it with nothing. " +
        "Use 'Pull Cloud → Local' to restore from cloud, or 'Force full sync' to merge.",
      );
    }

    this._isSyncing = true;
    this.stateManager.status = "syncing";
    log(`Push to cloud: overwriting cloud with local library (${guardItemCount} items, ${guardCollectionCount} collections)...`);

    const em = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const errors: string[] = [];
    let pushedTo = 0;

    try {
      await this.refuseToEraseUndownloadedFiles();
      await this.replica.init();

      const runOnProvider = async (conn?: ProviderConnection) => {
        const label = conn ? conn.key : (this.provider?.getName?.() ?? "provider");
        if (conn) {
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;
        }
        if (!conn || !this.provider) throw new Error(`${label}: no provider instance`);

        const cloudFolder = this.getCloudFolder();

        // Delete existing cloud data
        await this.deleteCloudFolder(cloudFolder);
        this.attachmentSync?.startEmptyManifest();

        // Re-create and push
        await this.firstDeviceSetup(this.remoteOf(conn));

        pushedTo++;
        if (conn) conn.lastSyncedTimestamp = Date.now();
      };

      if (this.connections.length > 0) {
        for (const conn of this.connections) {
          if (!conn.enabled) continue;
          try {
            await runOnProvider(conn);
          } catch (err) {
            errors.push(`${conn.key}: ${em(err)}`);
            logError(`Push to cloud failed for ${conn.key}`, err);
          }
        }
        this.saveConnectionState();
      } else {
        try {
          await runOnProvider();
        } catch (err) {
          errors.push(em(err));
          logError("Push to cloud failed", err);
        }
      }

      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = await this.replica.store.pendingCount();

      // No provider accepted the push → surface why.
      if (pushedTo === 0) {
        this.stateManager.status = "error";
        throw new Error(errors.length ? errors.join(" | ") : "push did not reach any provider");
      }

      this.stateManager.status = "idle";
      this.stateManager.lastSuccessfulSync = Date.now();
      const summary = `Pushed local library to ${pushedTo} provider(s)`;
      log("Push to cloud completed — " + summary);
      if (errors.length) log("Push completed with errors: " + errors.join(" | "));
      return errors.length ? `${summary} (errors: ${errors.join("; ")})` : summary;
    } catch (err) {
      this.stateManager.status = "error";
      logError("Push to cloud failed", err);
      throw err;
    } finally {
      this._isSyncing = false;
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
      await this.replica.init();
      await this.replica.scanLibrary();

      for (const conn of this.connections) {
        if (!conn.enabled) continue;
        this.activate(conn);
        try {
          summaries.push(`${conn.key}: ${await this.pullEverything(this.remoteOf(conn))}`);
          conn.lastSyncedTimestamp = Date.now();
        } catch (err) {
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
      this.stateManager.status = "error";
      logError("Pull from cloud failed", err);
      throw err;
    } finally {
      this.flushApplyErrors();
      this._isSyncing = false;
    }
  }

  /** The cloud's version of everything replaces the local one, see pullFromCloud(). */
  private async pullEverything(remote: Remote): Promise<string> {
    const manifest = await this.requireManifest(remote);
    const changes = await this.cloudLog.read(remote, manifest, true, true);
    if (!changes.incoming.size) throw new Error(changes.problems.join(" | ") || "cloud has no recoverable data");
    const { applied, failed } = await this.applyChanges(remote, changes, {
      legacyPeers: this.cloudLog.hasOldPeers(manifest), cloudWins: true,
    });
    try {
      const data = await remote.provider.download(`${remote.folder}/attachments/_manifest.json`);
      await this.downloadMissingFiles(JSON.parse(this.decodeBuffer(data)).files || {});
    } catch (err) {
      if (!isNotFoundError(err)) changes.problems.push(`attachments: ${errorMessage(err)}`);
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
   * Delete all cloud data for all connected providers.
   * Recursively deletes the ZotCloud folder and resets local state.
   */
  async deleteAllCloudData(): Promise<void> {
    if (this._isSyncing) {
      log("Sync in progress, cannot delete");
      return;
    }

    this._isSyncing = true;
    log("Deleting all cloud data...");

    try {
      this.stopPeriodicSync();

      const runOnProvider = async (conn?: ProviderConnection) => {
        if (conn) {
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;
        }
        if (!this.provider) return;

        const cloudFolder = this.getCloudFolder();
        await this.deleteCloudFolder(cloudFolder);
        // Some deletions may have failed, so trust only what is still there.
        this.attachmentSync?.forgetManifest();
        log(`Deleted cloud data from ${cloudFolder}`);
      };

      if (this.connections.length > 0) {
        for (const conn of this.connections) {
          try {
            await runOnProvider(conn);
          } catch (err) {
            logError(`Delete failed for ${conn.key}`, err);
          }
        }
      } else {
        await runOnProvider();
      }

      // Reset local state
      await this.replica.init();
      for (const conn of this.connections) await this.replica.store.forgetConnection(conn.key);
      this.stateManager.status = "idle";
      this.stateManager.lastSyncTimestamp = 0;
      this.stateManager.lastSuccessfulSync = 0;
      this.stateManager.pendingChanges = 0;

      log("All cloud data deleted and local state reset");
    } catch (err) {
      logError("Delete cloud data failed", err);
    } finally {
      this._isSyncing = false;
      if (this.connections.length > 0) this.startPeriodicSync();
    }
  }

  /**
   * Recursively delete a cloud folder.
   * Lists contents depth-first, deletes files then directories.
   */
  private async deleteCloudFolder(folderPath: string): Promise<void> {
    if (!this.provider) return;

    try {
      const items = await this.provider.list(folderPath);
      for (const item of items) {
        if (item.isDirectory) {
          await this.deleteCloudFolder(item.path);
        } else {
          try {
            await this.provider.delete(item.path);
          } catch (err) {
            logError(`Failed to delete file ${item.path}`, err);
          }
        }
      }
    } catch {
      // Folder may not exist or is empty
    }

    // Delete the folder itself
    try {
      await this.provider.delete(folderPath);
    } catch {
      // May already be gone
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
  }

  /** First device: create cloud structure and export full library */
  private async firstDeviceSetup(remote: Remote): Promise<void> {
    log("First device setup — creating cloud structure");
    for (const dir of ["", "/changelog", `/changelog/${this.stateManager.deviceId}`, "/attachments", "/snapshots"]) {
      await remote.provider.mkdir(remote.folder + dir);
    }
    await this.replica.store.forgetConnection(remote.key);
    await this.replica.scanLibrary();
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
    const changes = await this.cloudLog.read(remote, manifest, true);
    const { failed } = await this.applyChanges(remote, changes, {
      legacyPeers: this.cloudLog.hasOldPeers(manifest), joining: true,
    });
    if (changes.incomplete) throw new Error(changes.problems.join(" | "));

    // Without any attachment there is no attachment manifest.
    let files: Record<string, any> = {};
    try {
      const data = await remote.provider.download(`${remote.folder}/attachments/_manifest.json`);
      files = JSON.parse(this.decodeBuffer(data)).files || {};
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
    // A failed download stays queued and is reported, but must not keep this
    // device from registering.
    let problem: unknown = changes.problems.length ? new Error(changes.problems.join(" | ")) : null;
    try {
      await this.downloadMissingFiles(files);
    } catch (err) {
      problem ||= err;
    }

    await this.replica.queueMissing(remote.key, changes.incoming);
    await this.uploadChangedFiles(remote);
    await this.cloudLog.publish(remote, { create: true });
    await this.cloudLog.updateManifest(remote, { create: true });
    await this.replica.store.setMeta(`joined:${remote.key}`, true);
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

  private async syncMetadata(remote: Remote): Promise<void> {
    if (!await this.replica.store.getMeta(`joined:${remote.key}`)) return this.connect(remote);
    const manifest = await this.requireManifest(remote);
    const changes = await this.cloudLog.read(remote, manifest, false);
    await this.applyChanges(remote, changes, { legacyPeers: this.cloudLog.hasOldPeers(manifest) });
    // Unreadable files of another device are no reason to keep local changes back.
    const sent = await this.publishChanges(remote);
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

  /** Files first, so that the published change can name their hash. */
  private async publishChanges(remote: Remote): Promise<number> {
    await this.uploadChangedFiles(remote);
    return this.cloudLog.publish(remote);
  }

  /** Upload the files of attachments this connection is about to be told about. */
  private async uploadChangedFiles(remote: Remote): Promise<void> {
    const items: any[] = [];
    for (const { id, state } of await this.replica.store.pending(remote.key)) {
      const { lib, key } = parseRef(id);
      if (state.f.itemType !== "attachment" || state.f.deleted || state.f.linkMode === "linked_url") continue;
      const libraryID = libraryIDOf(lib);
      const item = libraryID !== null && Zotero.Items.getByLibraryAndKey(libraryID, key);
      if (item) items.push(item);
    }
    await this.uploadFiles(items, true);
  }

  private async uploadLibraryFiles(): Promise<void> {
    const items = activeLibraryItems(await Zotero.Items.getAll(Zotero.Libraries.userLibraryID))
      .filter(item => item.isAttachment() && item.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_LINKED_URL);
    await this.uploadFiles(items, false);
  }

  /** A file that fails does not keep the item's metadata back. */
  private async uploadFiles(items: any[], cancellable: boolean): Promise<void> {
    if (!items.length || !this.attachmentSync || !getPref("syncAttachments")) return;
    log(`Uploading ${items.length} attachments...`);
    const token = transferMonitor.token;
    transferMonitor.beginRun("Uploading attachments", items.length, cancellable);
    for (const item of items) {
      this.throwIfStopped();
      if (cancellable) token.throwIfCancelled();
      try {
        const hash = await this.attachmentSync.uploadAttachment(item, cancellable ? token : undefined);
        const lib = libOf(item.libraryID);
        if (hash && lib) await this.replica.setFileHash(refId({ lib, type: "item", key: item.key }), hash);
      } catch (err) {
        if (err instanceof TransferCancelledError) throw err;
        logError(`Attachment upload failed for ${item.key}`, err);
      }
    }
    transferMonitor.endRun();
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
    Zotero.Prefs.set("extensions.zotcloud.providers", JSON.stringify(configs));

    // Also update legacy single-provider pref for backward compat
    if (configs.length > 0) {
      Zotero.Prefs.set("extensions.zotcloud.provider", configs[0].key);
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

  /** Upload data, encrypting if the preference is enabled */
  private async encryptedUpload(
    remotePath: string,
    jsonData: string,
  ): Promise<void> {
    if (!this.provider) return;

    const encrypt = !!getPref("encryptData");
    if (encrypt) {
      const password = this.getEncryptionPassword();
      const encrypted = await Encryption.encryptString(jsonData, password);
      await this.provider.upload(remotePath + ".enc", encrypted);
    } else {
      await this.provider.upload(remotePath, jsonData);
    }
  }

  /** Download data, decrypting if encrypted */
  private async encryptedDownload(remotePath: string): Promise<string> {
    if (!this.provider) throw new Error("No provider");

    const encrypt = !!getPref("encryptData");
    if (encrypt) {
      try {
        const data = await this.provider.download(remotePath + ".enc");
        const password = this.getEncryptionPassword();
        return await Encryption.decryptString(data, password);
      } catch {
        // Fall through to unencrypted
      }
    }

    const data = await this.provider.download(remotePath);
    return this.decodeBuffer(data);
  }

  private getEncryptionPassword(): string {
    const password =
      (Zotero.Prefs.get("extensions.zotcloud.encryptionPassword") as string) ||
      this.stateManager.deviceId;
    return password;
  }
}
