import { ChangeEvent, CloudManifest, FileMetadata } from "./types";
import { StateManager } from "./state-manager";
import { ChangeTracker } from "./change-tracker";
import { ChangeLog } from "./change-log";
import { ConflictResolver } from "./conflict-resolver";
import { QueueManager } from "./queue-manager";
import { AttachmentSync, DownloadJob } from "./attachment-sync";
import { PendingDownload, PendingDownloads } from "./pending-downloads";
import { TransferCancelledError, transferMonitor } from "./transfer-monitor";
import { Snapshot, activeLibraryItems } from "./snapshot";
import { orderDependencies } from "./event-order";
import { CloudProvider } from "../providers/provider";
import { Encryption } from "../crypto/encryption";
import { debounce } from "../utils/debounce";
import { log, logError } from "../utils/logger";
import { errorMessage, isNotFoundError } from "../utils/transfer";
import { generateUUID } from "../utils/uuid";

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
 * SyncEngine orchestrates the full sync cycle: push local changes, pull remote
 * changes, merge via ConflictResolver, and apply to Zotero.
 *
 * Supports multiple simultaneous cloud providers. Each provider has its own
 * cloud folder, manifest, and sync tracking. Changes are pushed to ALL
 * connected providers and pulled from ALL providers.
 *
 * Sync protocol (per spec section 4.2):
 * PUSH: collect local ChangeEvents → batch JSON → upload to /changelog/{deviceId}/
 * PULL: read manifest → compare vector clocks → download new batches → apply
 */
/** Providers already checked for files that earlier versions left missing. */
const MISSING_CHECKED_PREF = "extensions.zotcloud.missingFilesChecked";
/** Connections whose first sync has not succeeded yet. */
const FIRST_SYNC_PREF = "extensions.zotcloud.firstSyncPending";

export class SyncEngine {
  private stateManager: StateManager;
  private changeTracker: ChangeTracker;
  private conflictResolver: ConflictResolver;
  private queueManager: QueueManager;
  private firstSyncRunning = new Set<string>();
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private debouncedSync: () => void;
  private _isSyncing = false;

  // Multi-provider: array of active connections
  private connections: ProviderConnection[] = [];

  // Active provider/cloudFolder/attachmentSync — swapped during sync iteration.
  // Also serves as backward-compatible single-provider access.
  private provider: CloudProvider | null = null;
  private attachmentSync: AttachmentSync | null = null;
  private _activeCloudFolder: string = "";

  constructor(stateManager: StateManager, changeTracker: ChangeTracker) {
    this.stateManager = stateManager;
    this.changeTracker = changeTracker;
    this.conflictResolver = new ConflictResolver();
    this.queueManager = new QueueManager();

    const debounceMs =
      (Zotero.Prefs.get("extensions.zotcloud.syncDebounceMs") as number) ||
      30000;
    this.debouncedSync = debounce(() => this.syncNow(), debounceMs);
  }

  // --- Provider management ---

  /** Add a provider connection. If key already exists, replaces it. */
  addProvider(key: string, provider: CloudProvider, cloudFolder?: string): void {
    const folder = cloudFolder ||
      (Zotero.Prefs.get("extensions.zotcloud.cloudFolderPath") as string) ||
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
        (Zotero.Prefs.get("extensions.zotcloud.providers") as string) || "[]",
      ) as ProviderConnectionConfig[];
      const saved = savedConfigs.find(c => c.key === key);
      if (saved) {
        conn.lastSyncedTimestamp = saved.lastSyncedTimestamp || 0;
      }
    } catch { /* parse error, ignore */ }

    this.connections.push(conn);

    // Set as active provider (backward compat)
    this.provider = provider;
    this.attachmentSync = conn.attachmentSync;
    this._activeCloudFolder = folder;

    log(`Provider added: ${key} (${provider.getName()}) → ${folder}`);
    this.saveConnectionState();
  }

  /** Remove a provider connection by key */
  removeProvider(key: string): void {
    this.connections = this.connections.filter(c => c.key !== key);
    // Forget the saved entry too: saveConnectionState keeps the ones it does not know.
    Zotero.Prefs.set("extensions.zotcloud.providers",
      JSON.stringify(SyncEngine.savedConfigs().filter(c => c.key !== key)));

    // Update active provider to first remaining connection
    if (this.connections.length > 0) {
      const first = this.connections[0];
      this.provider = first.provider;
      this.attachmentSync = first.attachmentSync;
      this._activeCloudFolder = first.cloudFolder;
    } else {
      this.provider = null;
      this.attachmentSync = null;
      this._activeCloudFolder = "";
    }

    log(`Provider removed: ${key}`);
    this.saveConnectionState();
    transferMonitor.clearNotice(`sync:${key}`);
    this.setFirstSyncPending(key, false);
    // The queue is kept: reconnecting continues where the downloads stopped.
    this.showPendingFailures()
      .catch(err => logError("Could not read pending downloads", err));
  }

  /**
   * Set the active cloud provider (backward compat).
   * Adds or replaces the connection using the provider type from prefs as key.
   */
  setProvider(provider: CloudProvider) {
    const key = (Zotero.Prefs.get("extensions.zotcloud.provider") as string) || "default";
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

  /** Get conflict resolver for UI */
  getConflictResolver(): ConflictResolver {
    return this.conflictResolver;
  }

  /** Schedule a debounced sync (called after item changes) */
  scheduleSync() {
    this.debouncedSync();
  }

  /** Start periodic sync timer */
  startPeriodicSync() {
    this.stopPeriodicSync();
    const interval =
      (Zotero.Prefs.get("extensions.zotcloud.syncInterval") as number) ||
      300000;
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

  /** Stop everything */
  stop() {
    this.stopPeriodicSync();
    this.queueManager.stop();
  }

  // --- Background attachment downloads ---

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
    if (!this.attachmentSync || !Zotero.Prefs.get("extensions.zotcloud.syncAttachments")) {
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
    if (!this.provider || !Zotero.Prefs.get("extensions.zotcloud.syncAttachments")) return;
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

    // Swap active provider to this connection
    this.provider = conn.provider;
    this._activeCloudFolder = conn.cloudFolder;
    this.attachmentSync = conn.attachmentSync;

    this.setFirstSyncPending(connKey, true);
    this.firstSyncRunning.add(connKey);
    try {
      await this.initialSync();
    } finally {
      this.firstSyncRunning.delete(connKey);
    }
    this.setFirstSyncPending(connKey, false);

    // Update connection sync state
    conn.lastSyncedTimestamp = Date.now();
    this.saveConnectionState();
  }

  private firstSyncPending(): string[] {
    return String(Zotero.Prefs.get(FIRST_SYNC_PREF) || "").split(",").filter(Boolean);
  }

  private setFirstSyncPending(key: string, pending: boolean): void {
    const keys = this.firstSyncPending().filter(k => k !== key);
    if (pending) keys.push(key);
    Zotero.Prefs.set(FIRST_SYNC_PREF, keys.join(","));
  }

  /**
   * Initial sync — called when connecting a provider for the first time.
   * Per spec section 4.1:
   * - If no manifest exists on cloud: export full library as initial snapshot
   * - If manifest exists: download snapshot, apply changelogs, register device
   */
  async initialSync(): Promise<void> {
    transferMonitor.resume(); // explicit user action
    if (!this.provider) throw new Error("No provider configured");

    this.stateManager.status = "syncing";
    log("Starting initial sync...");

    try {
      await ChangeLog.init();

      const cloudFolder = this.getCloudFolder();
      const manifestPath = `${cloudFolder}/manifest.json`;
      let existingManifest: CloudManifest | null = null;

      try {
        const data = await this.provider.download(manifestPath);
        existingManifest = JSON.parse(this.decodeBuffer(data));
      } catch (err) {
        // No manifest = first device. On a retry nobody is watching, so only a
        // definite "not found" may lead to writing the folder as a new one.
        const retry = this.firstSyncPending().includes(this.activeKey());
        if (retry && !isNotFoundError(err) && !/not_found/.test(errorMessage(err))) throw err;
      }

      if (!existingManifest) {
        await this.firstDeviceSetup();
      } else if (this.isOurOwnManifest(existingManifest)) {
        log("Found our own manifest from a previous session, running full re-sync");
        await this.firstDeviceSetup();
      } else {
        await this.joinExistingSync(existingManifest);
      }

      this.stateManager.status = "idle";
      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.lastSuccessfulSync = Date.now();
      log("Initial sync completed");
    } catch (err) {
      this.stateManager.status = "error";
      logError("Initial sync failed", err);
      throw err;
    }
  }

  // --- Incremental sync ---

  /**
   * Execute a full incremental sync cycle now.
   * Syncs with ALL connected providers sequentially.
   */
  async syncNow(options: { manual?: boolean; retryFailed?: boolean } = {}): Promise<void> {
    if (options.manual) transferMonitor.resume();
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
      await ChangeLog.init();

      // 1. Persist pending in-memory events to SQLite
      const pendingEvents = this.changeTracker.drainEvents();
      if (pendingEvents.length > 0) {
        await ChangeLog.appendBatch(pendingEvents);
        log(`Persisted ${pendingEvents.length} events to change log`);
      }

      const failures: string[] = [];
      if (this.connections.length > 0) {
        // Multi-provider: sync each connection
        for (const conn of this.connections) {
          if (!conn.enabled) continue;

          // Swap active provider to this connection
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;

          try {
            if (this.firstSyncRunning.has(conn.key)) continue;
            if (this.firstSyncPending().includes(conn.key)) {
              await this.initialSyncForConnection(conn.key);
              this.stateManager.status = "syncing";
              transferMonitor.clearNotice(`sync:${conn.key}`);
              continue;
            }
            log(`Syncing with ${conn.key}...`);
            const latestTimestamp = await this.pushSince(conn.lastSyncedTimestamp);
            let stoppedBy: Error | undefined;
            try {
              await this.pull();
              await this.queueFilesMissedEarlier();
            } finally {
              // Files whose metadata has landed do not wait for the rest.
              ({ stoppedBy } = await this.drainDownloads(options.retryFailed));
            }
            if (latestTimestamp > 0) conn.lastSyncedTimestamp = latestTimestamp;
            if (stoppedBy) throw stoppedBy;
            transferMonitor.clearNotice(`sync:${conn.key}`);
          } catch (err) {
            if (err instanceof TransferCancelledError) throw err;
            failures.push(conn.key);
            transferMonitor.notice(`sync:${conn.key}`, `${conn.key}: ${errorMessage(err)}`);
            logError(`Sync failed for ${conn.key}`, err);
          }
        }

        // Mark events as synced when ALL providers have them
        await this.markFullySyncedEvents();
        this.saveConnectionState();
      } else {
        // Single-provider backward compat (no connections array)
        await this.pushSince(0);
        await this.pull();
        const { stoppedBy } = await this.drainDownloads(options.retryFailed);
        if (stoppedBy) throw stoppedBy;
      }

      if (failures.length) throw new Error(`Sync incomplete for: ${failures.join(", ")}`);

      // Update state
      const unresolved = this.conflictResolver.getUnresolved();
      if (unresolved.length > 0) {
        transferMonitor.notice("conflicts", `${unresolved.length} conflict(s): your local version was kept, the remote change was not applied`);
      } else {
        transferMonitor.clearNotice("conflicts");
      }
      this.stateManager.status =
        unresolved.length > 0 ? "conflict" : "idle";
      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.lastSuccessfulSync = Date.now();
      this.stateManager.pendingChanges = await ChangeLog.unsyncedCount();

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
   * Force a full bidirectional sync: compare local library with cloud and reconcile.
   * 1. Export entire local library → push missing items to cloud
   * 2. Download cloud snapshot → apply missing items locally
   * 3. Update manifest and create fresh snapshot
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
      await ChangeLog.init();

      // Reset state so everything is re-evaluated
      this.stateManager.resetClock();
      this.stateManager.lastSyncTimestamp = 0;

      // Clear local changelog
      try {
        await Zotero.DB.queryAsync("DELETE FROM zotcloudChangeLog");
      } catch { /* table may not exist */ }

      // Reset per-connection timestamps
      for (const conn of this.connections) {
        conn.lastSyncedTimestamp = 0;
      }

      if (this.connections.length > 0) {
        for (const conn of this.connections) {
          if (!conn.enabled) continue;
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;

          try {
            log(`Force syncing with ${conn.key}...`);
            await this.reconcileWithCloud();
            reconciled++;
            conn.lastSyncedTimestamp = Date.now();
          } catch (err) {
            errors.push(`${conn.key}: ${em(err)}`);
            logError(`Force sync failed for ${conn.key}`, err);
          }
        }
        this.saveConnectionState();
      } else {
        try {
          await this.reconcileWithCloud();
          reconciled++;
        } catch (err) {
          errors.push(em(err));
          logError("Force sync failed", err);
        }
      }

      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = 0;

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

  /**
   * Full reconciliation with cloud for the active provider:
   * - Download cloud snapshot to find what cloud has
   * - Compare with local library
   * - Push local-only items to cloud
   * - Apply cloud-only items locally
   * - Create fresh snapshot
   */
  private async reconcileWithCloud(): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();
    const libraryID = Zotero.Libraries.userLibraryID;

    // 1. Collect ALL local items and collections by key
    const localItemKeys = new Set<string>();
    const localItems = await Zotero.Items.getAll(libraryID);
    for (const item of localItems) {
      if (item.isFeedItem) continue;
      localItemKeys.add(item.key);
    }
    const localCollectionKeys = new Set<string>();
    const localCollections = Zotero.Collections.getByLibrary(libraryID);
    for (const col of localCollections) {
      localCollectionKeys.add(col.key);
    }
    log(`Local library: ${localItemKeys.size} items, ${localCollectionKeys.size} collections`);

    // 2. Download cloud snapshot to see what cloud has
    const cloudItemKeys = new Set<string>();
    const cloudCollectionKeys = new Set<string>();
    let cloudEvents: ChangeEvent[] = [];

    try {
      // Merge EVERY device's latest snapshot (oldest→newest so the newest copy
      // wins on overlaps) — not just the globally-newest one, or a peer's entire
      // library would be missed (e.g. a fresh 56-item snapshot hiding a 20k one).
      const byDevice = await this.snapshotsByDevice(cloudFolder);
      const perDevice = Array.from(byDevice.values()).sort((a, b) => a.timestamp - b.timestamp);
      for (const snap of perDevice) {
        try {
          const snapshotData = await this.provider.download(snap.path);
          const evts: ChangeEvent[] = JSON.parse(new TextDecoder().decode(snapshotData));
          if (Array.isArray(evts)) cloudEvents.push(...evts);
        } catch (err) {
          log(`Could not read snapshot ${snap.path}: ${String(err)}`);
        }
      }

      for (const event of cloudEvents) {
        if (event.entityType === "item") cloudItemKeys.add(event.entityKey);
        if (event.entityType === "collection") cloudCollectionKeys.add(event.entityKey);
      }
      if (perDevice.length > 0) {
        log(`Cloud snapshots (${perDevice.length} device(s)): ${cloudItemKeys.size} items, ${cloudCollectionKeys.size} collections`);
      } else {
        log("No cloud snapshot found — will push entire local library");
      }
    } catch (err) {
      log("Could not read cloud snapshots — will push entire local library: " + String(err));
    }

    // 3. Apply cloud-only items locally (items on cloud but not local)
    let appliedFromCloud = 0;
    for (const event of cloudEvents) {
      const key = event.entityKey;
      if (event.entityType === "item" && !localItemKeys.has(key)) {
        try {
          await this.applyRemoteEvent(event);
          appliedFromCloud++;
        } catch (err) {
          logError(`Failed to apply cloud item ${key}`, err);
        }
      }
      if (event.entityType === "collection" && !localCollectionKeys.has(key)) {
        try {
          await this.applyRemoteEvent(event);
          appliedFromCloud++;
        } catch (err) {
          logError(`Failed to apply cloud collection ${key}`, err);
        }
      }
    }
    if (appliedFromCloud > 0) {
      log(`Applied ${appliedFromCloud} items/collections from cloud to local`);
    }

    // 4. Download missing files, also for items that were already here
    if (this.attachmentSync) {
      try {
        const attachManifestPath = `${cloudFolder}/attachments/_manifest.json`;
        const attachManifestData = await this.provider.download(attachManifestPath);
        const attachManifest = JSON.parse(this.decodeBuffer(attachManifestData));
        await this.downloadMissingFiles(attachManifest.files || {});
      } catch (err) {
        logError("Attachment download during reconciliation failed (non-fatal)", err);
      }
    }

    // 5. Push entire local library to cloud (re-export + new snapshot)
    log("Re-exporting local library to cloud...");
    await this.provider.mkdir(cloudFolder);
    await this.provider.mkdir(`${cloudFolder}/changelog`);
    await this.provider.mkdir(`${cloudFolder}/changelog/${this.stateManager.deviceId}`);
    await this.provider.mkdir(`${cloudFolder}/attachments`);
    await this.provider.mkdir(`${cloudFolder}/snapshots`);

    const events = await this.exportFullLibrary();
    log(`Exported ${events.length} events from local library`);

    if (events.length > 0) {
      // Upload attachments
      if (this.attachmentSync) {
        const attachmentEvents = events.filter(
          (e) => e.entityType === "item" && e.data.attachmentPath,
        );
        if (attachmentEvents.length > 0) {
          log(`Uploading ${attachmentEvents.length} attachments...`);
          let uploaded = 0;
          transferMonitor.beginRun("Uploading attachments", attachmentEvents.length, false);
          for (const event of attachmentEvents) {
            try {
              const item = Zotero.Items.getByLibraryAndKey(event.libraryID, event.entityKey);
              if (item) {
                const hash = await this.attachmentSync.uploadAttachment(item);
                if (hash) {
                  event.data.attachmentHash = hash;
                  uploaded++;
                }
              }
            } catch (err) {
              logError(`Attachment upload failed for ${event.entityKey}`, err);
            }
          }
          transferMonitor.endRun();
          log(`Attachment upload: ${uploaded}/${attachmentEvents.length}`);
        }
      }

      // Upload changelog
      const batchSize = 1000;
      for (let i = 0; i < events.length; i += batchSize) {
        const batch = events.slice(i, i + batchSize);
        const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const remotePath = `${cloudFolder}/changelog/${this.stateManager.deviceId}/${batchId}.json`;
        await this.provider.upload(remotePath, JSON.stringify(batch));
      }
    }

    // 6. Create fresh snapshot and update manifest
    await this.createSnapshot();
    await this.updateManifest(events.length);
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
      await ChangeLog.init();
      this.stateManager.resetClock();
      try { await Zotero.DB.queryAsync("DELETE FROM zotcloudChangeLog"); } catch {}

      const runOnProvider = async (conn?: ProviderConnection) => {
        const label = conn ? conn.key : (this.provider?.getName?.() ?? "provider");
        if (conn) {
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;
        }
        if (!this.provider) throw new Error(`${label}: no provider instance`);

        const cloudFolder = this.getCloudFolder();

        // Delete existing cloud data
        await this.deleteCloudFolder(cloudFolder);
        this.attachmentSync?.startEmptyManifest();

        // Re-create and push
        await this.firstDeviceSetup();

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
      this.stateManager.pendingChanges = 0;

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
   * Pull from cloud to local Zotero, overwriting local data with cloud state.
   * Downloads snapshot and applies all items from cloud. Does NOT delete local items
   * that aren't on cloud — only adds/updates from cloud.
   */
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

    const em = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const errors: string[] = [];     // hard failures (surface to user)
    const warnings: string[] = [];   // non-fatal (e.g. attachments)
    const summaries: string[] = [];
    let totalApplied = 0;

    try {
      await ChangeLog.init();
      this.stateManager.resetClock();
      try { await Zotero.DB.queryAsync("DELETE FROM zotcloudChangeLog"); } catch {}

      const runOnProvider = async (conn?: ProviderConnection): Promise<void> => {
        const label = conn ? conn.key : (this.provider?.getName?.() ?? "provider");
        if (conn) {
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;
        }
        if (!this.provider) throw new Error(`${label}: no provider instance`);

        const cloudFolder = this.getCloudFolder();

        // Download manifest (proves the folder is reachable + authenticated)
        let manifest: CloudManifest;
        try {
          const data = await this.provider.download(`${cloudFolder}/manifest.json`);
          manifest = JSON.parse(this.decodeBuffer(data));
        } catch (err) {
          throw new Error(`${label}: cannot read ${cloudFolder}/manifest.json — ${em(err)}`);
        }

        // Apply a list of ChangeEvents in dependency order (collections →
        // parent items → child items). Returns counts for reporting.
        const applyEvents = async (evts: ChangeEvent[]) => {
          let applied = 0, failed = 0;
          for (const event of orderDependencies(evts)) {
            if (await this.applyRemoteEventForced(event)) applied++;
            else failed++;
          }
          if (failed) warnings.push(`${label}: ${failed} entities could not be applied`);
          return { applied, failed, firstErr: failed ? "see apply error log" : "" };
        };

        let providerApplied = 0;

        // 1) Apply the newest snapshot PER DEVICE. Snapshots are per-device
        //    full-library dumps, so applying only the single globally-newest one
        //    silently drops every other device's library — e.g. a fresh 56-item
        //    snapshot from this device shadowing the peer's 20k snapshot. Apply
        //    oldest→newest so the most recent copy wins on any overlapping key.
        const byDevice = await this.snapshotsByDevice(cloudFolder);
        const perDevice = Array.from(byDevice.values()).sort((a, b) => a.timestamp - b.timestamp);
        let snapshotApplied = false;
        for (const snap of perDevice) {
          let events: ChangeEvent[];
          try {
            const snapshotData = await this.provider.download(snap.path);
            events = JSON.parse(this.decodeBuffer(snapshotData));
          } catch (err) {
            warnings.push(`${label}: failed to read snapshot ${snap.path} — ${em(err)}`);
            continue;
          }
          if (!Array.isArray(events) || events.length === 0) continue;
          log(`Applying snapshot ${snap.path} (${events.length} events)`);
          const r = await applyEvents(events);
          providerApplied += r.applied;
          snapshotApplied = true;
          summaries.push(`${label}: snapshot ${snap.path} → ${r.applied}/${events.length}` + (r.failed ? ` (${r.failed} failed: ${r.firstErr})` : ""));
        }
        if (!snapshotApplied) {
          summaries.push(`${label}: no usable snapshot (${perDevice.length} device snapshot(s), all empty/unreadable)`);
        }

        // 2) Replay ALL changelog batches from ALL devices (forced). This is how
        //    incrementally-synced libraries store their data; a directional pull
        //    must replay them too, otherwise data that never made it into a
        //    snapshot is lost.
        let changelogApplied = 0;
        let changelogBatches = 0;
        try {
          const deviceDirs = await this.provider.list(`${cloudFolder}/changelog`);
          for (const dir of deviceDirs) {
            if (!dir.isDirectory) continue;
            let batchFiles: FileMetadata[];
            try {
              batchFiles = await this.provider.list(dir.path);
            } catch { continue; }
            batchFiles = batchFiles
              .filter((f) => f.name.endsWith(".json") && !f.isDirectory)
              .sort((a, b) => a.name.localeCompare(b.name));
            for (const bf of batchFiles) {
              let events: ChangeEvent[];
              try {
                const data = await this.provider.download(bf.path);
                events = JSON.parse(this.decodeBuffer(data));
              } catch (err) {
                warnings.push(`${label}: failed to read changelog ${bf.name} — ${em(err)}`);
                continue;
              }
              if (!Array.isArray(events) || events.length === 0) continue;
              changelogBatches++;
              const r = await applyEvents(events);
              changelogApplied += r.applied;
            }
          }
        } catch (err) {
          log(`No changelog folder for ${label} (or unreadable): ${em(err)}`);
        }
        if (changelogBatches > 0) {
          summaries.push(`${label}: changelog ${changelogBatches} batch(es) → ${changelogApplied} events`);
        }

        providerApplied += changelogApplied;
        totalApplied += providerApplied;

        if (providerApplied === 0) {
          throw new Error(`${label}: cloud has no recoverable data (device snapshots: ${perDevice.length}, changelog batches: ${changelogBatches})`);
        }

        // Download attachments (non-fatal — reported as a warning if it fails)
        if (this.attachmentSync) {
          try {
            // Read the attachment manifest. Try the constructed path first; if the
            // server 404s on it (some WebDAV servers reject constructed deep paths),
            // fall back to listing the attachments folder and using the exact href
            // it returns for _manifest.json — same approach that works for snapshots.
            const attachManifestPath = `${cloudFolder}/attachments/_manifest.json`;
            let attachManifestData: ArrayBuffer;
            try {
              attachManifestData = await this.provider.download(attachManifestPath);
            } catch (firstErr) {
              const entries = await this.listIfPresent(`${cloudFolder}/attachments`);
              const manifestEntry = entries.find((f) => f.name === "_manifest.json" && !f.isDirectory);
              if (!manifestEntry) throw firstErr;
              log(`Attachment manifest via listing href: ${manifestEntry.path}`);
              attachManifestData = await this.provider.download(manifestEntry.path);
            }
            const attachManifest = JSON.parse(this.decodeBuffer(attachManifestData));
            await this.downloadMissingFiles(attachManifest.files || {});
          } catch (err) {
            warnings.push(`${label}: attachment download skipped — ${em(err)}`);
            log(`Attachment download skipped for ${label} (non-fatal): ${em(err)}`);
          }
        }

        if (warnings.length) throw new Error(warnings.join(" | "));
        this.stateManager.mergeClock(manifest.vectorClock);
        if (conn) conn.lastSyncedTimestamp = Date.now();
      };

      if (this.connections.length > 0) {
        for (const conn of this.connections) {
          if (!conn.enabled) continue;
          try {
            await runOnProvider(conn);
          } catch (err) {
            errors.push(em(err));
            logError(`Pull from cloud failed for ${conn.key}`, err);
          }
        }
        this.saveConnectionState();
      } else {
        try {
          await runOnProvider();
        } catch (err) {
          errors.push(em(err));
          logError("Pull from cloud failed", err);
        }
      }

      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = 0;

      // Nothing applied → the pull genuinely failed; tell the caller exactly why.
      if (totalApplied === 0 || errors.length || warnings.length) {
        this.stateManager.status = "error";
        throw new Error(errors.length ? errors.join(" | ") : "nothing found on cloud to pull");
      }

      this.stateManager.status = "idle";
      this.stateManager.lastSuccessfulSync = Date.now();
      const summary = `Pulled ${totalApplied} items — ${summaries.join("; ")}`;
      log("Pull from cloud completed — " + summary);
      const allWarnings = [...errors, ...warnings];
      if (allWarnings.length) log("Pull completed with warnings: " + allWarnings.join(" | "));
      return allWarnings.length ? `${summary} (warnings: ${allWarnings.join("; ")})` : summary;
    } catch (err) {
      this.stateManager.status = "error";
      logError("Pull from cloud failed", err);
      throw err;
    } finally {
      this.flushApplyErrors();
      this._isSyncing = false;
    }
  }

  /**
   * Apply a remote event, ignoring the deviceId check (used by directional sync).
   */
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

  private async applyRemoteEventForced(event: ChangeEvent): Promise<boolean> {
    let applyOk = true;
    this.changeTracker.isSyncing = true;
    try {
      if (event.entityType === "item") {
        await this.applyItemEvent(event);
      } else if (event.entityType === "collection") {
        await this.applyCollectionEvent(event);
      }
    } catch (err) {
      const detail = err instanceof Error
        ? `${err.message}${err.stack ? " | " + err.stack.split("\n").slice(0, 4).join(" <> ") : ""}`
        : String(err);
      logError(`Failed to apply ${event.type} for ${event.entityKey}: ${detail}`, err);
      this.recordApplyError(`${event.type} ${event.entityType}:${event.entityKey} -> ${detail}`);
      applyOk = false;
    } finally {
      this.changeTracker.isSyncing = false;
    }
    return applyOk;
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
      this.stop();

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
      this.stateManager.resetClock();
      this.stateManager.status = "idle";
      this.stateManager.lastSyncTimestamp = 0;
      this.stateManager.lastSuccessfulSync = 0;
      this.stateManager.pendingChanges = 0;
      try { await Zotero.DB.queryAsync("DELETE FROM zotcloudChangeLog"); } catch {}

      log("All cloud data deleted and local state reset");
    } catch (err) {
      logError("Delete cloud data failed", err);
    } finally {
      this._isSyncing = false;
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

  /** First device: create cloud structure and export full library */
  private async firstDeviceSetup(): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();
    log("First device setup — creating cloud structure");

    // Create directory structure
    await this.provider.mkdir(cloudFolder);
    await this.provider.mkdir(`${cloudFolder}/changelog`);
    await this.provider.mkdir(
      `${cloudFolder}/changelog/${this.stateManager.deviceId}`,
    );
    await this.provider.mkdir(`${cloudFolder}/attachments`);
    await this.provider.mkdir(`${cloudFolder}/snapshots`);

    // Export entire library as a batch of add events
    const events = await this.exportFullLibrary();
    const regularItems = events.filter(e => e.entityType === "item" && e.data.fields?.itemType !== "attachment" && e.data.fields?.itemType !== "note" && !e.data.annotationData);
    const noteItems = events.filter(e => e.entityType === "item" && (e.data.fields?.itemType === "note" || e.data.annotationData));
    const attachItems = events.filter(e => e.entityType === "item" && e.data.attachmentPath);
    const collectionItems = events.filter(e => e.entityType === "collection");
    log(`Exported ${events.length} total events: ${regularItems.length} references, ${attachItems.length} attachments, ${collectionItems.length} collections`);

    if (events.length > 0) {
      // Upload attachments first (populates attachmentHash in events)
      if (this.attachmentSync) {
        const attachmentEvents = events.filter(
          (e) => e.entityType === "item" && e.data.attachmentPath,
        );
        log(`Found ${attachmentEvents.length} attachment events to upload`);
        let uploadedCount = 0;
        let failedCount = 0;
        transferMonitor.beginRun("Uploading attachments", attachmentEvents.length, false);
        for (let i = 0; i < attachmentEvents.length; i++) {
          const event = attachmentEvents[i];
          try {
            const item = Zotero.Items.getByLibraryAndKey(
              event.libraryID,
              event.entityKey,
            );
            if (item) {
              const hash = await this.attachmentSync.uploadAttachment(item);
              if (hash) {
                event.data.attachmentHash = hash;
                uploadedCount++;
              } else {
                failedCount++;
              }
            }
          } catch (err) {
            failedCount++;
            logError(`Attachment upload failed for ${event.entityKey}`, err);
          }
          if ((i + 1) % 50 === 0 || i === attachmentEvents.length - 1) {
            log(`Attachment upload progress: ${i + 1}/${attachmentEvents.length} (${uploadedCount} uploaded, ${failedCount} skipped)`);
          }
        }
        transferMonitor.endRun();
        log(`Attachment upload complete: ${uploadedCount} uploaded, ${failedCount} skipped/failed`);
      }

      // Save to changelog and upload
      await ChangeLog.appendBatch(events);
      log(`Uploading ${events.length} changelog events...`);

      const batchSize = 1000;
      for (let i = 0; i < events.length; i += batchSize) {
        const batch = events.slice(i, i + batchSize);
        const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const remotePath = `${cloudFolder}/changelog/${this.stateManager.deviceId}/${batchId}.json`;
        await this.provider.upload(remotePath, JSON.stringify(batch));
        log(`Uploaded changelog batch ${i / batchSize + 1}: ${batch.length} events`);
      }
    }

    // Create initial snapshot
    log("Creating snapshot with all references and collections...");
    await this.createSnapshot();

    // Create manifest
    await this.updateManifest(events.length);
    log(`First device setup complete: ${regularItems.length} references + ${noteItems.length} notes/annotations + ${attachItems.length} attachments synced to cloud`);
  }

  /** Join existing sync: download and apply remote changes */
  private async joinExistingSync(manifest: CloudManifest): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();
    log(
      `Joining existing sync (${Object.keys(manifest.devices).length} devices)`,
    );

    await this.provider.mkdir(
      `${cloudFolder}/changelog/${this.stateManager.deviceId}`,
    );

    // Use the same checked recovery path as incremental sync. The old separate
    // restore path could skip collection/attachment failures during first setup.
    await this.pull();
    // What is left is queued downloads, which the normal sync retries. Running
    // the first sync again for one bad file would hold back local changes.
    this.setFirstSyncPending(this.activeKey(), false);

    // Download missing attachments from cloud
    if (this.attachmentSync) {
      try {
        log("Downloading attachments from cloud...");
        const attachManifestPath = `${cloudFolder}/attachments/_manifest.json`;
        const attachManifestData = await this.provider.download(attachManifestPath);
        const attachManifest = JSON.parse(this.decodeBuffer(attachManifestData));
        await this.downloadMissingFiles(attachManifest.files || {});
      } catch (err) {
        logError("Attachment download during join failed", err);
        throw err;
      }
    }

    this.stateManager.mergeClock(manifest.vectorClock);
    await this.updateManifest();
    log("Joined existing sync successfully");
  }

  /** Export entire Zotero library as ChangeEvent[] */
  private async exportFullLibrary(): Promise<ChangeEvent[]> {
    const events: ChangeEvent[] = [];
    const libraryID = Zotero.Libraries.userLibraryID;

    const syncStandaloneNotes = Zotero.Prefs.get("extensions.zotcloud.syncStandaloneNotes");
    const syncChildNotes = Zotero.Prefs.get("extensions.zotcloud.syncChildNotes");
    const syncAnnotations = Zotero.Prefs.get("extensions.zotcloud.syncAnnotations");

    const items = activeLibraryItems(await Zotero.Items.getAll(libraryID));
    for (const item of items) {
      if (item.isFeedItem) continue;
      if ((item as any).isAnnotation?.() && !syncAnnotations) continue;
      if (item.isNote?.()) {
        if (item.parentKey && !syncChildNotes) continue;
        if (!item.parentKey && !syncStandaloneNotes) continue;
      }

      const data = await this.serializeItem(item);
      events.push({
        id: generateUUID(),
        deviceId: this.stateManager.deviceId,
        timestamp: Date.now(),
        vectorClock: this.stateManager.incrementClock(),
        type: "add",
        entityType: "item",
        entityKey: item.key,
        libraryID: item.libraryID,
        data,
      });
    }

    const collections = Zotero.Collections.getByLibrary(libraryID);
    for (const collection of collections) {
      events.push({
        id: generateUUID(),
        deviceId: this.stateManager.deviceId,
        timestamp: Date.now(),
        vectorClock: this.stateManager.incrementClock(),
        type: "add",
        entityType: "collection",
        entityKey: collection.key,
        libraryID: collection.libraryID,
        data: {
          fields: {
            name: collection.name,
            parentKey: collection.parentKey || null,
          },
        },
      });
    }

    return events;
  }

  /** Serialize a Zotero item into ChangeEventData */
  /**
   * Convert a ChangeEvent payload into a Zotero API-JSON object suitable for
   * Item.fromJSON(). The inverse of serializeItem(). Collection membership is
   * applied separately after save (collections must already exist locally), so
   * it is intentionally omitted here.
   */
  private eventDataToApiJSON(event: ChangeEvent): any {
    const d = (event.data || {}) as any;
    const obj: any = { itemType: d.fields?.itemType || "document" };
    for (const [field, value] of Object.entries(d.fields || {})) {
      if (field === "itemType") continue;
      obj[field] = value;
    }
    if (d.creators?.length) {
      obj.creators = d.creators.map((c: any) => ({
        creatorType: c.creatorType,
        firstName: c.firstName || "",
        lastName: c.lastName || "",
      }));
    }
    if (d.tags?.length) obj.tags = d.tags;
    if (d.parentKey) obj.parentItem = d.parentKey;
    if (d.noteContent !== undefined) obj.note = d.noteContent;

    // Attachments need linkMode/filename/contentType in the JSON or fromJSON
    // builds a bare item with no itemAttachments row (a broken attachment whose
    // file, even when downloaded, never links). Snapshots from older builds only
    // carry attachmentPath, so reconstruct the rest: a stored file → imported_file
    // with the path's basename as filename; otherwise a bare URL → linked_url.
    if (obj.itemType === "attachment") {
      const basename = (p?: string) =>
        p ? p.split(/[\\/]/).filter(Boolean).pop() : undefined;
      const filename = d.filename || basename(d.attachmentPath);
      if (d.linkMode) {
        obj.linkMode = d.linkMode;
        if (filename) obj.filename = filename;
        obj.contentType = d.contentType || (filename ? this.guessContentType(filename) : undefined);
      } else if (filename) {
        obj.linkMode = "imported_file";
        obj.filename = filename;
        obj.contentType = d.contentType || this.guessContentType(filename);
      } else if (obj.url) {
        obj.linkMode = "linked_url";
      }
      if (obj.contentType === undefined) delete obj.contentType;
    }
    return obj;
  }

  /** Best-effort MIME type from a file extension, for rebuilding attachments
   * whose snapshot lacks an explicit contentType. */
  private guessContentType(filename: string): string {
    const ext = (filename.split(".").pop() || "").toLowerCase();
    const map: Record<string, string> = {
      pdf: "application/pdf",
      html: "text/html",
      htm: "text/html",
      txt: "text/plain",
      rtf: "application/rtf",
      doc: "application/msword",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ppt: "application/vnd.ms-powerpoint",
      pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      xls: "application/vnd.ms-excel",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      epub: "application/epub+zip",
      djvu: "image/vnd.djvu",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      tiff: "image/tiff",
      csv: "text/csv",
      xml: "application/xml",
      json: "application/json",
    };
    return map[ext] || "application/octet-stream";
  }

  private async serializeItem(item: any): Promise<ChangeEvent["data"]> {
    const data: ChangeEvent["data"] = {
      fields: {},
      creators: [],
      tags: [],
      collections: [],
    };

    data.fields!.itemType = Zotero.ItemTypes.getName(item.itemTypeID);

    const fieldIDs = Zotero.ItemFields.getItemTypeFields(item.itemTypeID);
    for (const fieldID of fieldIDs) {
      const fieldName = Zotero.ItemFields.getName(fieldID);
      try {
        const value = item.getField(fieldName);
        if (value !== undefined && value !== null && value !== "") {
          data.fields![fieldName] = value;
        }
      } catch {
        // Some fields may not be readable
      }
    }

    data.creators = item.getCreators().map((c: any) => ({
      firstName: c.firstName || "",
      lastName: c.lastName || "",
      creatorType: Zotero.CreatorTypes.getName(c.creatorTypeID),
    }));

    data.tags = item.getTags();

    data.collections = item
      .getCollections()
      .map((colID: number) => Zotero.Collections.get(colID)?.key)
      .filter(Boolean);

    // Parent key for child items
    if (item.parentKey) {
      data.parentKey = item.parentKey;
    }

    if (item.isAttachment()) {
      // Capture the attachment metadata needed to rebuild the itemAttachments
      // row on the other side (link mode, MIME type, stored file name).
      try {
        data.linkMode = Zotero.Attachments.linkModeToName(item.attachmentLinkMode);
      } catch { /* not a linkable attachment */ }
      if (item.attachmentContentType) data.contentType = item.attachmentContentType;
      try {
        const fn = item.attachmentFilename;
        if (fn) data.filename = fn;
      } catch { /* linked_url has no filename */ }

      try {
        const path = await item.getFilePathAsync();
        if (path) {
          data.attachmentPath = path;

          try {
            const { computeFileHash } = await import("../crypto/hashing");
            const fileExists = await IOUtils.exists(path);
            if (fileExists) {
              data.attachmentHash = await computeFileHash(path);
            }
          } catch {
            // Hash computation may fail for missing/locked files
          }
        }
      } catch {
        // File may not exist
      }
    }

    // Note content
    if (item.isNote?.()) {
      try { data.noteContent = item.getNote(); } catch { /* skip */ }
    }

    // Annotation data
    if ((item as any).isAnnotation?.()) {
      try {
        data.annotationData = {
          type: item.annotationType || "",
          pageLabel: item.annotationPageLabel || "",
          position: item.annotationPosition || "{}",
          color: item.annotationColor || "",
          comment: item.annotationComment || "",
          text: item.annotationText || "",
          sortIndex: item.annotationSortIndex || "",
          tags: item.getTags(),
        };
      } catch { /* skip */ }
    }

    return data;
  }

  // --- Incremental sync helpers ---

  /**
   * Push local changes to the active provider since a given timestamp.
   * Returns the latest event timestamp that was pushed, or 0 if nothing pushed.
   */
  private async pushSince(sinceTimestamp: number): Promise<number> {
    if (!this.provider) return 0;

    const events = await ChangeLog.getSince(sinceTimestamp);
    if (events.length === 0) {
      log("No local changes to push");
      return 0;
    }

    const cloudFolder = this.getCloudFolder();
    const deviceId = this.stateManager.deviceId;

    // Ensure our changelog directory exists
    await this.provider.mkdir(`${cloudFolder}/changelog/${deviceId}`);

    // Handle attachments: upload for add/modify, delete for delete
    if (this.attachmentSync) {
      const attachmentEvents = events.filter(
        (e) =>
          e.entityType === "item" &&
          (e.type === "add" || e.type === "modify") &&
          e.data.attachmentPath,
      );
      if (attachmentEvents.length > 0) {
        log(`Uploading ${attachmentEvents.length} attachments...`);
        const token = transferMonitor.token;
        transferMonitor.beginRun("Uploading attachments", attachmentEvents.length, true);
        for (const event of attachmentEvents) {
          // Nothing is published yet, so the next sync simply starts over.
          token.throwIfCancelled();
          const item = Zotero.Items.getByLibraryAndKey(
            event.libraryID,
            event.entityKey,
          );
          if (item) {
            const hash = await this.attachmentSync.uploadAttachment(item, token);
            if (hash) {
              event.data.attachmentHash = hash;
            }
          }
        }
        transferMonitor.endRun();
      }

      const deleteEvents = events.filter(
        (e) => e.entityType === "item" && e.type === "delete",
      );
      if (deleteEvents.length > 0) {
        log(`Processing ${deleteEvents.length} delete events for cloud attachments...`);
        for (const event of deleteEvents) {
          try {
            const count = await this.attachmentSync.deleteAttachmentByItemKey(event.entityKey);
            if (count > 0) {
              log(`Deleted ${count} cloud attachment(s) for item ${event.entityKey}`);
            }
          } catch (err) {
            logError(`Failed to delete cloud attachment for ${event.entityKey}`, err);
          }
        }
      }
    }

    // Batch events (max 1000 per batch per spec)
    const batchSize = 1000;
    for (let i = 0; i < events.length; i += batchSize) {
      const batch = events.slice(i, i + batchSize);
      const batchId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const remotePath = `${cloudFolder}/changelog/${deviceId}/${batchId}.json`;

      await this.provider.upload(remotePath, JSON.stringify(batch));
      log(`Pushed batch ${batchId} (${batch.length} events)`);
    }

    await this.updateManifest();

    return events[events.length - 1].timestamp;
  }

  /** Pull remote changes from cloud */
  private async pull(): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();

    // An unreadable manifest is a failed sync, not an empty library.
    const data = await this.provider.download(`${cloudFolder}/manifest.json`);
    const manifest: CloudManifest = JSON.parse(this.decodeBuffer(data));
    if (!manifest?.vectorClock || typeof manifest.vectorClock !== "object") {
      throw new Error("Invalid cloud manifest");
    }

    // Recover any snapshot-only data from other devices first (data that was
    // compacted into a snapshot and pruned from the changelog).
    await this.applyRemoteSnapshots(cloudFolder);

    // Check if there are remote changelog changes
    if (!this.stateManager.hasRemoteChanges(manifest.vectorClock)) {
      log("No remote changelog changes detected");
      return;
    }

    // Collect all unsynced local events for conflict detection
    const localEvents = await ChangeLog.getUnsynced();
    const localEventsByKey = new Map<string, ChangeEvent>();
    for (const event of localEvents) {
      localEventsByKey.set(
        `${event.entityType}:${event.entityKey}`,
        event,
      );
    }

    // Winning remote events are collected here and applied in dependency order
    // after all changelogs are read (not inline in file order).
    const toApply: ChangeEvent[] = [];

    // Process each remote device's changelog
    for (const [remoteDeviceId, counter] of Object.entries(
      manifest.vectorClock,
    )) {
      if (remoteDeviceId === this.stateManager.deviceId) continue;

      const ourCounter =
        this.stateManager.getClock()[remoteDeviceId] || 0;
      if (counter <= ourCounter) continue;

      const changelogDir = `${cloudFolder}/changelog/${remoteDeviceId}`;
      const files = await this.listIfPresent(changelogDir);

      files.sort((a, b) => a.name.localeCompare(b.name));

      // Batches already folded into a snapshot we applied are redundant.
      const appliedSnap = this.stateManager.getAppliedSnapshot(remoteDeviceId);

      for (const file of files) {
        if (!file.name.endsWith(".json") || file.isDirectory) continue;
        const batchTsMatch = file.name.match(/^(\d+)/);
        if (batchTsMatch && parseInt(batchTsMatch[1], 10) <= appliedSnap) continue;

        try {
          const data = await this.provider.download(file.path);
          const events: ChangeEvent[] = JSON.parse(this.decodeBuffer(data));

          for (const remoteEvent of events) {
            const key = `${remoteEvent.entityType}:${remoteEvent.entityKey}`;
            const localEvent = localEventsByKey.get(key);

            if (localEvent) {
              const conflict = this.conflictResolver.detectConflict(
                localEvent,
                remoteEvent,
              );

              if (conflict) {
                const winner = this.conflictResolver.autoResolve(
                  localEvent,
                  remoteEvent,
                  conflict,
                );

                if (winner === null) {
                  log(
                    `Unresolvable conflict on ${key}, field: ${conflict.fieldName}`,
                  );
                  continue;
                }

                if (winner === remoteEvent) {
                  toApply.push(remoteEvent);
                }
              } else {
                toApply.push(this.conflictResolver.mergeEvents(localEvent, remoteEvent));
              }
            } else {
              toApply.push(remoteEvent);
            }
          }
        } catch (err) {
          logError(`Failed to process changelog ${file.path}`, err);
          throw err;
        }
      }
    }

    // Collapse to the last event per entity so an add+delete / delete+re-add from
    // ONE device in the same round resolves to its final state regardless of the
    // type-ordered apply below. (Across devices the last-iterated device wins, as
    // in the previous behavior; genuine cross-device field conflicts are handled
    // by the changelog conflict resolver above, not here.)
    const latest = new Map<string, ChangeEvent>();
    for (const e of toApply) latest.set(`${e.entityType}:${e.entityKey}`, e);
    const finalEvents = Array.from(latest.values());

    // Do not acknowledge the remote clock until every event has landed.
    const ordered = [
      ...finalEvents.filter(e => e.type === "delete"),
      ...orderDependencies(finalEvents.filter(e => e.type !== "delete")),
    ];
    for (const event of ordered) {
      if (!await this.applyRemoteEvent(event)) {
        throw new Error(`Remote event could not be applied: ${event.entityType}:${event.entityKey}`);
      }
    }

    this.stateManager.mergeClock(manifest.vectorClock);
    this.flushApplyErrors();
  }

  /** Apply a single remote change event to the local Zotero library */
  private async applyRemoteEvent(event: ChangeEvent): Promise<boolean> {
    if (event.deviceId === this.stateManager.deviceId) return true;

    let applyOk = true;
    this.changeTracker.isSyncing = true;

    try {
      if (event.entityType === "item") {
        await this.applyItemEvent(event);
      } else if (event.entityType === "collection") {
        await this.applyCollectionEvent(event);
      }
    } catch (err) {
      const detail = err instanceof Error
        ? `${err.message}${err.stack ? " | " + err.stack.split("\n").slice(0, 4).join(" <> ") : ""}`
        : String(err);
      logError(`Failed to apply ${event.type} for ${event.entityKey}: ${detail}`, err);
      this.recordApplyError(`${event.type} ${event.entityType}:${event.entityKey} -> ${detail}`);
      applyOk = false;
    } finally {
      this.changeTracker.isSyncing = false;
    }
    return applyOk;
  }

  private async applyItemEvent(event: ChangeEvent): Promise<void> {
    switch (event.type) {
      case "add":
      case "modify": {
        let item = Zotero.Items.getByLibraryAndKey(
          event.libraryID,
          event.entityKey,
        );

        if (!item && event.type === "modify") {
          log(`Item ${event.entityKey} not found locally, treating modify as add`);
        }

        if (!item) {
          // Create an item exactly the way Zotero's own sync does
          // (resource://zotero/xpcom/sync/syncLocal.js): construct typeless, set
          // libraryID + key, then loadPrimaryData() to initialize the object's
          // "loaded" state. Setting the key marks the object _identified; WITHOUT
          // loadPrimaryData the subsequent setType/setField/setCreators throw
          // UnloadedDataException — which is exactly why a pull created 0 of the
          // ~20k incoming items. WITH it, the object is treated as a fully-loaded
          // (empty) new item and fromJSON below populates it cleanly.
          item = new Zotero.Item();
          item.libraryID = event.libraryID;
          item.key = event.entityKey;
          await item.loadPrimaryData();
        }

        // Apply the payload through Zotero's own importer. fromJSON is what the
        // built-in sync and translators use: it sets itemType, fields, creators,
        // tags, note content and parent robustly (non-strict — it coerces unknown
        // creator types and skips unknown fields instead of throwing). This
        // replaces the hand-rolled setType/setField/setCreators sequence, which
        // hit the key-vs-data load-ordering trap and aborted before saveTx.
        item.fromJSON(this.eventDataToApiJSON(event));

        // Annotation payload is not carried as top-level JSON fields, so apply it
        // after fromJSON (the item is loaded by now, so these setters are safe).
        if (event.data.annotationData) {
          const ann = event.data.annotationData;
          try {
            item.annotationType = ann.type;
            if (ann.pageLabel) item.annotationPageLabel = ann.pageLabel;
            if (ann.position) item.annotationPosition = ann.position;
            if (ann.color) item.annotationColor = ann.color;
            if (ann.comment !== undefined) item.annotationComment = ann.comment;
            if (ann.text !== undefined) item.annotationText = ann.text;
            if (ann.sortIndex) item.annotationSortIndex = ann.sortIndex;
          } catch { /* some annotation props may not be settable */ }
        }

        // Queue the file before the item exists: if Zotero quits in between, the
        // queue entry is dropped later, whereas a missing entry would never be
        // noticed. The transfer itself runs after all metadata is applied.
        if (event.data.attachmentHash && this.attachmentSync && item.isAttachment() &&
            Zotero.Prefs.get("extensions.zotcloud.syncAttachments")) {
          await PendingDownloads.add(
            this.activeKey(), event.libraryID, event.entityKey, event.data.attachmentHash,
          );
        }

        await item.saveTx({ skipNotifier: true });

        // Collection membership — set AFTER the item exists (setCollections on an
        // unsaved item is unreliable). Top-level items only; children inherit.
        if (event.data.collections && !event.data.parentKey) {
          const collIDs: number[] = [];
          for (const key of event.data.collections) {
            const coll = Zotero.Collections.getByLibraryAndKey(event.libraryID, key);
            if (coll) collIDs.push(coll.id);
          }
          if (collIDs.length > 0) {
            try {
              item.setCollections(collIDs);
              await item.saveTx({ skipNotifier: true });
            } catch { /* non-fatal */ }
          }
        }
        break;
      }

      case "delete": {
        if (this.attachmentSync) {
          try {
            await this.attachmentSync.deleteAttachmentByItemKey(event.entityKey);
          } catch {
            // Best-effort cloud cleanup
          }
        }

        const item = Zotero.Items.getByLibraryAndKey(
          event.libraryID,
          event.entityKey,
        );
        if (item) {
          await item.eraseTx({ skipNotifier: true });
        }
        break;
      }
    }
  }

  private async applyCollectionEvent(event: ChangeEvent): Promise<void> {
    switch (event.type) {
      case "add":
      case "modify": {
        let collection = Zotero.Collections.getByLibraryAndKey(
          event.libraryID,
          event.entityKey,
        );

        if (!collection) {
          collection = new Zotero.Collection();
          collection.libraryID = event.libraryID;
          collection.key = event.entityKey;
          // Same load-ordering trap as items: setting the key marks the object
          // _identified, after which the name setter throws UnloadedDataException.
          // loadPrimaryData() initializes the new key's load state (matches
          // Zotero's own sync). Without it, every incoming collection failed —
          // which is why a recovered library came back with 0 collections.
          await collection.loadPrimaryData();
        }

        if (event.data.fields?.name) {
          collection.name = event.data.fields.name;
        }

        // Nested collection hierarchy — set/clear the parent.
        const parentKey = (event.data.fields as any)?.parentKey;
        try {
          if (parentKey) {
            const parent = Zotero.Collections.getByLibraryAndKey(event.libraryID, parentKey);
            if (parent) collection.parentID = parent.id;
          } else if (parentKey === null && (collection as any).parentID) {
            (collection as any).parentID = false;
          }
        } catch { /* parent may not exist yet */ }

        await collection.saveTx({ skipNotifier: true });
        break;
      }

      case "delete": {
        const collection = Zotero.Collections.getByLibraryAndKey(
          event.libraryID,
          event.entityKey,
        );
        if (collection) {
          await collection.eraseTx({ skipNotifier: true });
        }
        break;
      }
    }
  }

  /** Update the remote manifest with our device info and vector clock */
  private async updateManifest(itemCount?: number): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();
    const manifestPath = `${cloudFolder}/manifest.json`;

    let manifest: CloudManifest;

    try {
      const data = await this.provider.download(manifestPath);
      manifest = JSON.parse(this.decodeBuffer(data));
    } catch {
      manifest = {
        version: "1.0",
        schemaVersion: 1,
        libraryName: "My Zotero Library",
        libraryID: Zotero.Libraries.userLibraryID || 1,
        createdAt: new Date().toISOString(),
        lastModified: new Date().toISOString(),
        devices: {},
        vectorClock: {},
        totalItems: 0,
        totalAttachments: 0,
        snapshotInterval:
          (Zotero.Prefs.get(
            "extensions.zotcloud.snapshotInterval",
          ) as number) || 86400,
      };
    }

    manifest.devices[this.stateManager.deviceId] = {
      name: this.stateManager.getDeviceName(),
      lastSeen: new Date().toISOString(),
      zoteroVersion: Zotero.version || "unknown",
      pluginVersion: "0.1.0",
    };

    const ourClock = this.stateManager.getClock();
    for (const [deviceId, counter] of Object.entries(ourClock)) {
      manifest.vectorClock[deviceId] = Math.max(
        manifest.vectorClock[deviceId] || 0,
        counter,
      );
    }

    if (itemCount !== undefined) {
      manifest.totalItems = itemCount;
    }

    manifest.lastModified = new Date().toISOString();

    await this.provider.upload(
      manifestPath,
      JSON.stringify(manifest, null, 2),
    );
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
      const json = Zotero.Prefs.get("extensions.zotcloud.providers") as string;
      if (json) {
        const configs = JSON.parse(json) as ProviderConnectionConfig[];
        if (Array.isArray(configs) && configs.length > 0) {
          return configs;
        }
      }
    } catch { /* parse error */ }

    // Migrate from legacy single-provider pref
    const legacy = Zotero.Prefs.get("extensions.zotcloud.provider") as string;
    if (legacy) {
      const cloudFolder =
        (Zotero.Prefs.get("extensions.zotcloud.cloudFolderPath") as string) || "/ZotCloud";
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

  /**
   * Mark events as synced in the ChangeLog when ALL providers have them.
   * Uses the minimum lastSyncedTimestamp across all connections.
   */
  private async markFullySyncedEvents(): Promise<void> {
    const enabled = this.connections.filter(c => c.enabled);
    if (!enabled.length) return;
    const minTimestamp = Math.min(...enabled.map(c => c.lastSyncedTimestamp));
    if (minTimestamp > 0) await ChangeLog.markSyncedBefore(minTimestamp);
  }

  // --- Utilities ---

  /** Check if a manifest was created solely by this device (no other devices) */
  private isOurOwnManifest(manifest: CloudManifest): boolean {
    const devices = Object.keys(manifest.devices);
    return devices.length === 1 && devices[0] === this.stateManager.deviceId;
  }

  private getCloudFolder(): string {
    // Multi-provider: use the active connection's cloud folder
    if (this._activeCloudFolder) return this._activeCloudFolder;
    return (
      (Zotero.Prefs.get("extensions.zotcloud.cloudFolderPath") as string) ||
      "/ZotCloud"
    );
  }

  private decodeBuffer(data: ArrayBuffer): string {
    return new TextDecoder().decode(data);
  }

  /** Create a snapshot and upload to cloud. Optionally prune old changelogs. */
  async createSnapshot(): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();
    const libraryID = Zotero.Libraries.userLibraryID;

    const { data, meta } = await Snapshot.generate(
      libraryID,
      this.stateManager.deviceId,
    );

    const snapshotPath = `${cloudFolder}/snapshots/${meta.timestamp}.json`;
    await this.provider.upload(snapshotPath, data);

    const metaPath = `${cloudFolder}/snapshots/${meta.timestamp}.meta.json`;
    await this.provider.upload(metaPath, JSON.stringify(meta, null, 2));

    log(`Snapshot uploaded: ${snapshotPath}`);

    await this.garbageCollect(meta.timestamp);
  }

  /**
   * Delete OUR OWN device's changelogs/snapshots that a fresh snapshot has
   * superseded. Critically, this never touches another device's changelog or
   * snapshot: a snapshot only ever contains the creating device's local
   * library (see Snapshot.generate), so deleting another device's data here —
   * as the old code did across all device folders — permanently destroyed
   * changes that no snapshot had captured. Each device prunes only its own.
   */
  private async garbageCollect(beforeTimestamp: number): Promise<void> {
    if (!this.provider) return;

    const cloudFolder = this.getCloudFolder();
    const myDeviceId = this.stateManager.deviceId;

    try {
      // 1. Prune only OUR OWN changelog batches older than our new snapshot.
      let deletedCount = 0;
      const ownChangelogDir = `${cloudFolder}/changelog/${myDeviceId}`;
      try {
        const files = await this.provider.list(ownChangelogDir);
        for (const file of files) {
          if (!file.name.endsWith(".json") || file.isDirectory) continue;
          const tsMatch = file.name.match(/^(\d+)/);
          if (tsMatch && parseInt(tsMatch[1], 10) < beforeTimestamp) {
            await this.provider.delete(file.path);
            deletedCount++;
          }
        }
      } catch { /* our changelog dir may not exist yet */ }
      if (deletedCount > 0) {
        log(`Garbage collected ${deletedCount} of our own old changelog files`);
      }

      // 2. Snapshot retention: keep each device's newest snapshot (its
      //    baseline), but only ever delete OUR OWN older snapshots.
      const snapshots = await this.listIfPresent(`${cloudFolder}/snapshots`);
      const snapshotFiles = snapshots
        .filter((f) => f.name.endsWith(".json") && !f.name.endsWith(".meta.json") && !f.isDirectory)
        .sort((a, b) => b.name.localeCompare(a.name)); // newest first

      let keptOwn = false;
      for (const snap of snapshotFiles) {
        const owner = await this.snapshotOwner(cloudFolder, snap.name);
        // Unknown owner or another device → leave it alone.
        if (owner !== myDeviceId) continue;
        if (!keptOwn) { keptOwn = true; continue; } // keep our newest
        await this.provider.delete(snap.path);
        const metaName = snap.name.replace(/\.json$/, ".meta.json");
        try {
          await this.provider.delete(`${cloudFolder}/snapshots/${metaName}`);
        } catch { /* ignore */ }
      }

      await ChangeLog.deleteOlderThan(beforeTimestamp);
    } catch (err) {
      logError("Garbage collection failed", err);
    }
  }

  /** Read a snapshot's owning deviceId from its .meta.json (null if unknown). */
  private async snapshotOwner(cloudFolder: string, snapshotName: string): Promise<string | null> {
    if (!this.provider) return null;
    try {
      const metaName = snapshotName.replace(/\.json$/, ".meta.json");
      const data = await this.provider.download(`${cloudFolder}/snapshots/${metaName}`);
      const meta = JSON.parse(this.decodeBuffer(data));
      return typeof meta?.deviceId === "string" ? meta.deviceId : null;
    } catch {
      return null;
    }
  }

  /** A folder that definitely does not exist holds nothing. */
  private async listIfPresent(path: string): Promise<FileMetadata[]> {
    try {
      return await this.provider!.list(path);
    } catch (err) {
      if (isNotFoundError(err)) return [];
      throw err;
    }
  }

  /** Map each device to its newest snapshot on the cloud (keyed by meta.deviceId). */
  private async snapshotsByDevice(
    cloudFolder: string,
  ): Promise<Map<string, { timestamp: number; path: string }>> {
    const result = new Map<string, { timestamp: number; path: string }>();
    if (!this.provider) return result;

    const snapshots = await this.listIfPresent(`${cloudFolder}/snapshots`);
    const snapshotFiles = snapshots.filter(
      f => f.name.endsWith(".json") && !f.name.endsWith(".meta.json") && !f.isDirectory,
    );

    for (const snap of snapshotFiles) {
      const tsMatch = snap.name.match(/^(\d+)/);
      if (!tsMatch) continue;
      const timestamp = parseInt(tsMatch[1], 10);
      const owner = await this.snapshotOwner(cloudFolder, snap.name);
      if (!owner) throw new Error(`Cannot identify snapshot owner: ${snap.name}`);
      const existing = result.get(owner);
      if (!existing || timestamp > existing.timestamp) {
        result.set(owner, { timestamp, path: snap.path });
      }
    }
    return result;
  }

  /**
   * Apply each OTHER device's latest not-yet-applied snapshot. This is how a
   * device recovers changes that were compacted into a snapshot and pruned from
   * the changelog: the old incremental pull() read only changelogs, so once a
   * device's changes lived only in its snapshot they were never picked up.
   * Idempotent — applyRemoteEvent upserts by key, and appliedSnapshot markers
   * stop us re-applying the same snapshot every cycle.
   */
  private async applyRemoteSnapshots(cloudFolder: string): Promise<void> {
    if (!this.provider) return;

    const byDevice = await this.snapshotsByDevice(cloudFolder);
    if (byDevice.size === 0) return;

    // A snapshot is the peer's FULL library at compaction time, emitted as
    // "add" events with no per-item timestamps and no tombstones. So it is only
    // safe to use it to FILL GAPS — never to overwrite an entity we already have
    // (that could revert a newer local edit) and never to recreate something we
    // deleted locally (tombstone check below). Updates to existing items arrive
    // through the peer's changelog, which is conflict-resolved separately.
    const deletedKeys = await ChangeLog.deletedEntityKeys();

    for (const [deviceId, snap] of byDevice) {
      if (deviceId === this.stateManager.deviceId) continue;
      if (snap.timestamp <= this.stateManager.getAppliedSnapshot(deviceId)) continue;

      try {
        const data = await this.provider.download(snap.path);
        const events: ChangeEvent[] = JSON.parse(this.decodeBuffer(data));
        if (!Array.isArray(events)) throw new Error("Invalid snapshot payload");

        let added = 0;
        let failed = 0;
        for (const event of orderDependencies(events)) {
          const key = `${event.entityType}:${event.entityKey}`;
          if (deletedKeys.has(key)) continue; // don't resurrect our own deletions
          const exists = event.entityType === "collection"
            ? !!Zotero.Collections.getByLibraryAndKey(event.libraryID, event.entityKey)
            : !!Zotero.Items.getByLibraryAndKey(event.libraryID, event.entityKey);
          if (exists) continue; // add-only: keep the local copy
          const ok = await this.applyRemoteEvent(event);
          if (ok) added++; else failed++;
        }
        // Only mark the snapshot applied if everything landed. Marking it after
        // failures would permanently skip it on later syncs (poisoned marker).
        if (failed === 0) {
          this.stateManager.setAppliedSnapshot(deviceId, snap.timestamp);
        }
        log(`Applied ${deviceId} snapshot: ${added} new entities, ${failed} failed (of ${events.length})`);
        if (failed) throw new Error(`${failed} snapshot entities could not be applied`);
      } catch (err) {
        logError(`Failed to apply snapshot for device ${deviceId}`, err);
        throw err;
      }
    }
  }

  /** Upload data, encrypting if the preference is enabled */
  private async encryptedUpload(
    remotePath: string,
    jsonData: string,
  ): Promise<void> {
    if (!this.provider) return;

    const encrypt = !!Zotero.Prefs.get("extensions.zotcloud.encryptData");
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

    const encrypt = !!Zotero.Prefs.get("extensions.zotcloud.encryptData");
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
