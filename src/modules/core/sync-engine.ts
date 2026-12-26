import { ChangeEvent, CloudManifest, FileMetadata } from "./types";
import { StateManager } from "./state-manager";
import { ChangeTracker } from "./change-tracker";
import { ChangeLog } from "./change-log";
import { ConflictResolver } from "./conflict-resolver";
import { transferSlots } from "./queue-manager";
import { AttachmentSync } from "./attachment-sync";
import { PendingDownloads } from "./pending-downloads";
import { PendingUploads } from "./pending-uploads";
import { FileConflict, FileState } from "./file-state";
import {
  acceptChange, drainDownloads, drainUploads, findChangedFiles, listMissingFiles, MissingFile, queueMissingFiles,
  queueUnsyncedFiles, recoverMissingFiles, resolveFileConflict, showFileConflicts, TransferTotals,
} from "./file-sync";
import {
  AbandonPlan, abandonOperation, CloudTarget, executePush, executeRemoval, localHashes, planAbandon, planCleanupTarget, planDeleteTarget,
  planPushTarget, PROTOCOL, PushPlan, RemovalPlan, RemovalResult, PushContent, resumePush,
} from "./cloud-plan";
import { Operation, OperationJournal } from "./operation-journal";
import { closeStore } from "./store";
import { normalizeCloudFolder } from "../utils/remote-path";
import { TransferCancelledError, transferMonitor } from "./transfer-monitor";
import { Snapshot, activeLibraryItems } from "./snapshot";
import { orderDependencies } from "./event-order";
import { CloudProvider } from "../providers/provider";
import { Encryption } from "../crypto/encryption";
import { debounce } from "../utils/debounce";
import { log, logError } from "../utils/logger";
import { errorMessage, isNotFoundError } from "../utils/transfer";
import { generateUUID } from "../utils/uuid";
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

export class SyncEngine {
  private stateManager: StateManager;
  private changeTracker: ChangeTracker;
  private conflictResolver: ConflictResolver;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private debouncedSync: () => void;
  private _isSyncing = false;
  private _stopped = false;
  /** Why the last pushSince() left files in the upload queue. */
  private uploadsStoppedBy?: Error;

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

  /** Get conflict resolver for UI */
  getConflictResolver(): ConflictResolver {
    return this.conflictResolver;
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
      const item = Zotero.Items.getByLibraryAndKey(entry.libraryID, entry.itemKey) as any;
      const name = item?.getDisplayTitle?.() || entry.itemKey;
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
      transferMonitor.notice(`sync:${conn.key}`, `${conn.key}: ${errorMessage(run.stoppedBy)}`);
    }
    if (run.done < run.total) throw new Error(`${run.total - run.done}/${run.total} attachments could not be downloaded`);
  }

  /**
   * Upload the files of these events together with whatever is still queued.
   * Afterwards an event names a content hash only if the cloud has that content.
   */
  private async uploadFilesOf(
    events: ChangeEvent[], options: { force?: boolean; only?: boolean; unsynced?: boolean } = {},
  ): Promise<{ failed: string[]; stoppedBy?: Error }> {
    if (!this.attachmentSync) return { failed: [] };
    const conn = this.activeConnection();
    const withFile = events.filter(e => e.entityType === "item" && e.type !== "delete" && e.data.attachmentPath);
    const keyOf = (e: ChangeEvent) => `${e.libraryID}:${e.entityKey}`;
    const keys = new Set(withFile.map(keyOf));
    let failed: string[] = [];
    let stoppedBy: Error | undefined;
    if (getPref("syncAttachments")) {
      for (const event of withFile) await PendingUploads.add(conn.key, event.libraryID, event.entityKey);
      if (options.unsynced) await queueUnsyncedFiles(conn);
      const run = await drainUploads(conn, {
        force: options.force,
        only: options.only ? keys : undefined,
        // Events of this push are published after this, with the right hash.
        announce: async item => { if (!keys.has(`${item.libraryID}:${item.key}`)) await this.announceFile(item); },
      });
      const finished = run.done + run.noFile + run.tooLarge;
      if (run.cancelled) {
        throw new TransferCancelledError(`Cancelled: ${run.total - finished} of ${run.total} files not uploaded`);
      }
      failed = run.failures;
      stoppedBy = run.stoppedBy;
      if (stoppedBy && run.total > finished + failed.length) {
        failed.push(`${run.total - finished - failed.length} more not tried: ${errorMessage(stoppedBy)}`);
      }
    }
    await this.nameSyncedFiles(withFile);
    return { failed, stoppedBy };
  }

  /** An event may name a content only if the cloud has it; others would look for it in vain. */
  private async nameSyncedFiles(events: ChangeEvent[]): Promise<void> {
    for (const event of events) {
      if (event.entityType !== "item" || !event.data.attachmentPath) continue;
      const synced = await FileState.synced(this.activeKey(), event.libraryID, event.entityKey);
      if (synced) event.data.attachmentHash = synced.hash;
      else delete event.data.attachmentHash;
    }
  }

  /** Tell the other devices that an item has a new file. */
  private async announceFile(item: any): Promise<void> {
    await ChangeLog.append({
      id: generateUUID(),
      deviceId: this.stateManager.deviceId,
      timestamp: Date.now(),
      vectorClock: this.stateManager.incrementClock(),
      type: "modify",
      entityType: "item",
      entityKey: item.key,
      libraryID: item.libraryID,
      data: await this.serializeItem(item),
    });
  }

  /** Move what the tracker holds in memory to the change log. */
  private async persistPendingEvents(): Promise<void> {
    const pendingEvents = this.changeTracker.drainEvents();
    if (pendingEvents.length === 0) return;
    await ChangeLog.appendBatch(pendingEvents);
    log(`Persisted ${pendingEvents.length} events to change log`);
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
    return listMissingFiles(this.connections.filter(c => c.enabled));
  }

  /** Download files chosen from listMissingFiles(), by their id. */
  async recoverMissingFiles(ids: string[]): Promise<TransferTotals> {
    transferMonitor.resume(); // explicit user action
    const result = await this.runExclusive(() =>
      recoverMissingFiles(this.connections.filter(c => c.enabled), ids));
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
      const { announce } = await resolveFileConflict(this.connections, id, choice);
      if (announce) await this.announceFile(announce);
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

    // Swap active provider to this connection
    this.provider = conn.provider;
    this._activeCloudFolder = conn.cloudFolder;
    this.attachmentSync = conn.attachmentSync;

    await this.initialSync();

    // Update connection sync state
    conn.lastSyncedTimestamp = Date.now();
    this.saveConnectionState();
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
        // Only a definite "not found" means first device.
        if (!isNotFoundError(err)) throw err;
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
      await ChangeLog.init();

      // 1. Persist pending in-memory events to SQLite
      await this.persistPendingEvents();
      try {
        for (const item of await findChangedFiles(options.manual)) {
          await this.announceFile(item);
          await acceptChange(item);
        }
      } catch (err) {
        // Library data does not have to wait for it; the next sync looks again.
        logError("Could not look for changed files", err);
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
            log(`Syncing with ${conn.key}...`);
            this.uploadsStoppedBy = undefined;
            const latestTimestamp = await this.pushSince(conn.lastSyncedTimestamp, options.retryFailed);
            let stoppedBy: Error | undefined;
            try {
              await this.pull();
              await this.reportFilesMissedEarlier();
            } finally {
              // Files whose metadata has landed do not wait for the rest.
              ({ stoppedBy } = await drainDownloads(this.activeConnection(), options.retryFailed));
            }
            if (latestTimestamp > 0) conn.lastSyncedTimestamp = latestTimestamp;
            stoppedBy ||= this.uploadsStoppedBy;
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
      }

      if (failures.length) throw new Error(`Sync incomplete for: ${failures.join(", ")}`);

      await showFileConflicts().catch(err => logError("Could not count file conflicts", err));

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

      // Local changes stay in the change log until the cloud has them.
      await this.persistPendingEvents();
      const startedAt = Date.now();

      if (this.connections.length > 0) {
        for (const conn of this.connections) {
          if (!conn.enabled) continue;
          this.provider = conn.provider;
          this._activeCloudFolder = conn.cloudFolder;
          this.attachmentSync = conn.attachmentSync;

          try {
            log(`Force syncing with ${conn.key}...`);
            const problems = await this.reconcileWithCloud();
            reconciled++;
            conn.lastSyncedTimestamp = startedAt; // it published the whole library
            errors.push(...problems.map(p => `${conn.key}: ${p}`));
          } catch (err) {
            if (err instanceof TransferCancelledError) throw err;
            errors.push(`${conn.key}: ${em(err)}`);
            logError(`Force sync failed for ${conn.key}`, err);
          }
        }
        this.saveConnectionState();
      } else {
        try {
          errors.push(...await this.reconcileWithCloud());
          reconciled++;
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          errors.push(em(err));
          logError("Force sync failed", err);
        }
      }

      this.stateManager.lastSyncTimestamp = Date.now();
      this.stateManager.pendingChanges = await ChangeLog.unsyncedCount();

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

  /**
   * Full reconciliation with cloud for the active provider:
   * - Download cloud snapshot to find what cloud has
   * - Compare with local library
   * - Push local-only items to cloud
   * - Apply cloud-only items locally
   * - Create fresh snapshot
   */
  private async reconcileWithCloud(): Promise<string[]> {
    if (!this.provider) return [];
    /** What did not work although the rest did. */
    const problems: string[] = [];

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
      this.throwIfStopped();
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
    try {
      await this.downloadMissingFiles(false);
    } catch (err) {
      if (err instanceof TransferCancelledError) throw err;
      problems.push(errorMessage(err));
      logError("Attachment download during reconciliation failed", err);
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
      const { failed } = await this.uploadFilesOf(events, { force: true });
      if (failed.length) problems.push(`${failed.length} file(s) could not be uploaded: ${failed.slice(0, 3).join("; ")}`);

      // Upload changelog
      const batchSize = 1000;
      for (let i = 0; i < events.length; i += batchSize) {
        this.throwIfStopped();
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
      const result = await executePush(target, await this.pushContent(conn), transferMonitor.token, {
        fingerprint: approved?.fingerprint,
        deleteAttachments: deleteAttachments ? approved!.attachmentsOnlyInCloud : [],
      });
      conn.lastSyncedTimestamp = startedAt;
      await this.forgetSupersededOperations(target);
      return result;
    }, done => `Pushed local library to ${done} provider(s)`);
  }

  /** This library, as a push sends it. */
  private async pushContent(conn: ProviderConnection): Promise<PushContent> {
    await ChangeLog.init();
    await this.persistPendingEvents();
    return {
      deviceId: this.stateManager.deviceId,
      events: async () => [
        ...await this.exportFullLibrary(),
        // Other devices still have to hear about these.
        ...(await ChangeLog.getSince(conn.lastSyncedTimestamp)).filter(e => e.type === "delete"),
      ],
      uploadFiles: async events => (await this.uploadFilesOf(events, { force: true, only: true })).failed,
      snapshot: () => Snapshot.generate(Zotero.Libraries.userLibraryID, this.stateManager.deviceId),
      manifest: (previous, itemCount) => this.describeDevice(previous, itemCount),
    };
  }

  /** manifest.json with this device in it. Keeps what other devices wrote; clocks never go back. */
  private describeDevice(previous: CloudManifest | null, itemCount: number): CloudManifest {
    const now = new Date().toISOString();
    const vectorClock = { ...previous?.vectorClock };
    for (const [id, counter] of Object.entries(this.stateManager.getClock())) {
      vectorClock[id] = Math.max(vectorClock[id] || 0, counter);
    }
    return {
      version: "1.0",
      schemaVersion: 1,
      libraryName: "My Zotero Library",
      libraryID: Zotero.Libraries.userLibraryID || 1,
      createdAt: now,
      totalAttachments: 0,
      snapshotInterval: getPref("snapshotInterval") || 86400,
      ...previous,
      devices: {
        ...previous?.devices,
        [this.stateManager.deviceId]: {
          name: this.stateManager.getDeviceName(),
          lastSeen: now,
          zoteroVersion: Zotero.version || "unknown",
          pluginVersion: "0.1.0",
          protocol: PROTOCOL,
        },
      },
      vectorClock,
      lastModified: now,
      totalItems: itemCount,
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
      this.stateManager.pendingChanges = await ChangeLog.unsyncedCount();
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
        // Later syncs send new changes only; Push or Force full sync send everything.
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
      await resumePush(target, op, await this.pushContent(conn), transferMonitor.token);
      conn.lastSyncedTimestamp = startedAt;
      return { removed: [], failed: [] };
    }, () => "The interrupted push is complete. Nothing was removed; Push again to review and remove the older data", [target]);
  }

  /** Exactly what abandoning would remove. Changes nothing. */
  async planAbandonOperation(op: Operation): Promise<AbandonPlan> {
    return this.runExclusive(() => planAbandon(this.targetOf(op), op));
  }

  /**
   * Forget the operation. Removes only the files listed in `plan`, if nothing
   * refers to them by now; without a plan it removes nothing.
   */
  async abandonOperation(op: Operation, plan?: AbandonPlan): Promise<{ removed: string[]; kept: string[] }> {
    const result = await this.runExclusive(() => abandonOperation(this.targetOf(op), op, plan?.remove || []));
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
      await this.persistPendingEvents();
      const startedAt = Date.now();
      const applied = new Set<string>();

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
          let count = 0, failed = 0;
          for (const event of orderDependencies(evts)) {
            transferMonitor.token.throwIfCancelled();
            if (await this.applyRemoteEventForced(event)) {
              count++;
              applied.add(`${event.entityType}:${event.entityKey}`);
            } else failed++;
          }
          if (failed) warnings.push(`${label}: ${failed} entities could not be applied`);
          return { applied: count, failed, firstErr: failed ? "see apply error log" : "" };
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
            } catch (err) {
              warnings.push(`${label}: failed to list ${dir.path} — ${em(err)}`);
              continue;
            }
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
          if (err instanceof TransferCancelledError) throw err;
          if (!isNotFoundError(err)) warnings.push(`${label}: failed to read the changelog folder — ${em(err)}`);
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

        // Pull restores everything the cloud has, also files removed here before.
        try {
          await this.downloadMissingFiles(true);
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          warnings.push(`${label}: ${em(err)}`);
        }

        if (warnings.length) throw new Error(warnings.join(" | "));
        this.stateManager.mergeClock(manifest.vectorClock);
      };

      if (this.connections.length > 0) {
        for (const conn of this.connections) {
          if (!conn.enabled) continue;
          try {
            await runOnProvider(conn);
          } catch (err) {
            if (err instanceof TransferCancelledError) throw err;
            errors.push(em(err));
            logError(`Pull from cloud failed for ${conn.key}`, err);
          }
        }
        this.saveConnectionState();
      } else {
        try {
          await runOnProvider();
        } catch (err) {
          if (err instanceof TransferCancelledError) throw err;
          errors.push(em(err));
          logError("Pull from cloud failed", err);
        }
      }

      this.stateManager.lastSyncTimestamp = Date.now();

      // Nothing applied → the pull genuinely failed; tell the caller exactly why.
      if (totalApplied === 0 || errors.length || warnings.length) {
        this.stateManager.status = "error";
        throw new Error(errors.length ? errors.join(" | ") : "nothing found on cloud to pull");
      }

      // The cloud version replaced these; other local changes still have to be sent.
      for (const event of await ChangeLog.getUnsynced()) {
        if (event.timestamp < startedAt && applied.has(`${event.entityType}:${event.entityKey}`)) {
          await Zotero.DB.queryAsync("DELETE FROM zotcloudChangeLog WHERE id = ?", [event.id]);
        }
      }
      this.stateManager.pendingChanges = await ChangeLog.unsyncedCount();
      this.stateManager.status = "idle";
      this.stateManager.lastSuccessfulSync = Date.now();
      const summary = `Pulled ${totalApplied} items — ${summaries.join("; ")}`;
      log("Pull from cloud completed — " + summary);
      const allWarnings = [...errors, ...warnings];
      if (allWarnings.length) log("Pull completed with warnings: " + allWarnings.join(" | "));
      return allWarnings.length ? `${summary} (warnings: ${allWarnings.join("; ")})` : summary;
    } catch (err) {
      this.actionFailed("Pull from cloud", err);
      throw err;
    } finally {
      transferMonitor.endRun();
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
    this.throwIfStopped();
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
      // Files that fail stay queued and are announced when they are there.
      await this.uploadFilesOf(events, { force: true });

      // Save to changelog and upload
      await ChangeLog.appendBatch(events);
      log(`Uploading ${events.length} changelog events...`);

      const batchSize = 1000;
      for (let i = 0; i < events.length; i += batchSize) {
        this.throwIfStopped();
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

    // Download missing attachments from cloud
    await this.downloadMissingFiles(false);

    this.stateManager.mergeClock(manifest.vectorClock);
    await this.updateManifest();
    log("Joined existing sync successfully");
  }

  /** Export entire Zotero library as ChangeEvent[] */
  private async exportFullLibrary(): Promise<ChangeEvent[]> {
    const events: ChangeEvent[] = [];
    const libraryID = Zotero.Libraries.userLibraryID;

    const syncStandaloneNotes = getPref("syncStandaloneNotes");
    const syncChildNotes = getPref("syncChildNotes");
    const syncAnnotations = getPref("syncAnnotations");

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
            const fileExists = await IOUtils.exists(path);
            if (fileExists) {
              data.attachmentHash = (await FileState.read(item.libraryID, item.key, path)).hash;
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
  private async pushSince(sinceTimestamp: number, retryFailed = false): Promise<number> {
    if (!this.provider) return 0;

    // Upload first; files that waited from earlier syncs add events of their own.
    this.uploadsStoppedBy = (await this.uploadFilesOf(
      await ChangeLog.getSince(sinceTimestamp), { force: retryFailed, unsynced: true },
    )).stoppedBy;
    const events = await ChangeLog.getSince(sinceTimestamp);
    if (events.length === 0) {
      log("No local changes to push");
      return 0;
    }
    await this.nameSyncedFiles(events);

    const cloudFolder = this.getCloudFolder();
    const deviceId = this.stateManager.deviceId;

    // Ensure our changelog directory exists
    await this.provider.mkdir(`${cloudFolder}/changelog/${deviceId}`);

    // Items erased here (not those restored since): their files stay in the cloud, marked.
    const erased = events
      .filter(e => e.entityType === "item" && e.type === "delete")
      .map(e => ({ key: e.entityKey, item: Zotero.Items.getByLibraryAndKey(e.libraryID, e.entityKey) as any }))
      .filter(({ item }) => !item || item.deleted)
      .map(({ key }) => key);
    if (erased.length > 0) await this.attachmentSync?.markRemoved(erased);

    // Batch events (max 1000 per batch per spec)
    const batchSize = 1000;
    for (let i = 0; i < events.length; i += batchSize) {
        this.throwIfStopped();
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
    this.throwIfStopped();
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
            getPref("syncAttachments")) {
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
        // The device that erased the item marks its file in the cloud.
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
      protocol: PROTOCOL,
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
      getPref("cloudFolderPath") ||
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
