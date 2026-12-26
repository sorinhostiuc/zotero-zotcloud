import { ChangeTracker } from "./modules/core/change-tracker";
import { StateManager } from "./modules/core/state-manager";
import { Replica } from "./modules/core/replica";
import { SyncEngine, ProviderConnectionConfig } from "./modules/core/sync-engine";
import { initToolbar } from "./modules/ui/toolbar";
import { initPreferences } from "./modules/ui/preferences";
import { transferMonitor } from "./modules/core/transfer-monitor";
import { openWebDAVFolder } from "./modules/ui/browser-connection";
import { initProgressWindow, openProgressWindow, closeProgressWindow } from "./modules/ui/progress-window";
import { closeConflictsWindow, initConflictsWindow, openConflictsWindow } from "./modules/ui/conflicts-window";
import { CloudProvider } from "./modules/providers/provider";
import { runMigrations } from "./modules/utils/migration";
import {
  prepareCredentials,
  WebDAVProvider,
  webdavPassword,
  webdavSettings,
} from "./modules/providers/webdav";
import { createProvider, isWebDAVProvider, ProviderType } from "./modules/providers/factory";
import { connectionNotice, disposeCredentials, unlockStore } from "./modules/core/credentials";
import { log, logError } from "./modules/utils/logger";
import { errorMessage } from "./modules/utils/transfer";
import { getPref, settleAttachmentLimit, takeNewlyDefaultedOptions } from "./modules/utils/prefs";
import { closeAddonWindows } from "./modules/utils/lifecycle";
import { tr } from "./modules/utils/l10n";
import { initBrowserPage } from "./modules/ui/browser-page";
import { actionOutcome } from "./modules/ui/outcome";

let changeTracker: ChangeTracker | null = null;
let stateManager: StateManager | null = null;
let syncEngine: SyncEngine | null = null;
let replica: Replica | null = null;
let shuttingDown = false;
let prefPaneID: string | null = null;
/** Every main window that has our menu and toolbar, with the way to remove them. */
const windows = new Map<Window, () => void>();

async function onStartup() {
  try {
    await Promise.all([
      Zotero.initializationPromise,
      Zotero.unlockPromise,
      Zotero.uiReadyPromise,
    ]);
    if (shuttingDown) return;

    log("Zotero ready, initializing ZotCloud...");

    // Run schema migrations
    try {
      await runMigrations();
    } catch (err) {
      Zotero.log("[ZotCloud] Migration failed: " + String(err), "error");
    }

    // Initialize state manager (device ID, vector clocks)
    stateManager = new StateManager();
    await stateManager.init();

    // Initialize change tracker (Notifier listener)
    replica = new Replica(stateManager);
    changeTracker = new ChangeTracker(replica);

    // Initialize sync engine
    syncEngine = new SyncEngine(stateManager, replica);
    changeTracker.register();

    // A local edit should schedule a (debounced) sync, not wait up to 5 minutes
    // for the periodic timer.
    changeTracker.setOnChange(() => {
      if (getPref("syncOnChange")) syncEngine?.scheduleSync();
    });

    // Expose for UI access
    (Zotero.ZotCloud as any).stateManager = stateManager;
    (Zotero.ZotCloud as any).changeTracker = changeTracker;
    (Zotero.ZotCloud as any).syncEngine = syncEngine;
    (Zotero.ZotCloud as any).initPreferences = initPreferences;
    (Zotero.ZotCloud as any).transferMonitor = transferMonitor;
    (Zotero.ZotCloud as any).initProgressWindow = initProgressWindow;
    (Zotero.ZotCloud as any).initConflictsWindow = initConflictsWindow;
    (Zotero.ZotCloud as any).tr = tr;
    (Zotero.ZotCloud as any).initBrowserPage = initBrowserPage;
    // Before restoring: a new connection made later must not count.
    announceSettings();

    // The Cloud Browser asks for the login here, so it never travels in a URL.
    (Zotero.ZotCloud as any).getWebDAVLogin = async (key: string) =>
      ({ ...webdavSettings(key), password: await webdavPassword(key) });
    (Zotero.ZotCloud as any).openWebDAVFolder = (login: Parameters<typeof openWebDAVFolder>[1]) =>
      openWebDAVFolder(syncEngine, login);
    // Move secrets left in preferences to the password manager
    await prepareCredentials()
      .catch(err => logError("Could not prepare the saved sign-ins", err));
    // Auto-restore provider from saved prefs
    await restoreProvider(syncEngine);
    if (shuttingDown) return;
    syncEngine.showPendingFailures()
      .catch(err => logError("Could not read pending downloads", err));

    log("Plugin started, device: " + stateManager.deviceId);

    await registerPreferencePane();
    if (shuttingDown) return;

    // Windows that are already open get no onMainWindowLoad call.
    for (const win of Zotero.getMainWindows()) {
      if (win?.document?.readyState === "complete") setupUI(win);
    }
  } catch (err) {
    Zotero.log("[ZotCloud] STARTUP FAILED: " + String(err), "error");
  }
}

/** Things the user should know, said in the indicator only. */
function announceSettings(): void {
  const connected = SyncEngine.loadConnectionConfigs().length > 0;
  settleAttachmentLimit(connected);
  const defaulted = takeNewlyDefaultedOptions(connected);
  if (defaulted.length) {
    const options = defaulted.map(name => tr(`zotcloud-option-${name}`)).join(", ");
    transferMonitor.notice("defaults", tr("zotcloud-notice-defaults", { options }), true);
  }
}

async function registerPreferencePane(): Promise<void> {
  try {
    prefPaneID = await Zotero.PreferencePanes.register({
      pluginID: "zotcloud@sorin.hostiuc",
      src: "chrome://zotcloud/content/pane.xhtml",
      label: "ZotCloud",
      image: "chrome://zotcloud/content/icons/zotcloud-32.svg",
    });
  } catch (err) {
    Zotero.log("[ZotCloud] PreferencePanes.register failed: " + String(err), "error");
  }
}

/**
 * Restore all saved provider connections from preferences.
 * Supports multiple simultaneous providers.
 * Migrates from legacy single-provider pref if needed.
 */
async function restoreProvider(engine: SyncEngine) {
  const configs = SyncEngine.loadConnectionConfigs();

  if (configs.length === 0) {
    log("No saved providers, skipping auto-restore");
    return;
  }

  log(`Restoring ${configs.length} provider connection(s)...`);
  let restoredCount = 0;

  for (const config of configs) {
    if (!config.enabled) continue;

    try {
      await restoreSingleProvider(engine, config);
      restoredCount++;
    } catch (err) {
      logError(`Failed to restore provider ${config.key}`, err);
      connectionNotice(config.key, err);
      // Don't clear the saved provider — user can reconnect manually
    }
  }

  if (restoredCount > 0) {
    const forcePullOnce = Zotero.Prefs.get("extensions.zotcloud.forcePullOnce");
    if (forcePullOnce) {
      // One-time recovery escape hatch. A forced pull applies the cloud state in
      // dependency order (collections → parent items → child items), which
      // restores collection membership that the add-only snapshot fill on a
      // normal sync cannot. Self-clears so it runs exactly once. Not awaited —
      // it runs in the background so startup isn't blocked.
      Zotero.Prefs.set("extensions.zotcloud.forcePullOnce", false);
      log("forcePullOnce set — running a one-time forced pull from cloud");
      // Erase any row-less attachment items first so the pull recreates them as
      // NEW (Zotero only INSERTs the itemAttachments row for new items), then
      // pull. Not awaited at top level — runs in the background so startup isn't
      // blocked.
      (async () => {
        try {
          const erased = await engine.eraseBrokenAttachments();
          log(`forcePullOnce: erased ${erased} broken attachment(s) before pull`);
          const r = await engine.pullFromCloud();
          log(`forcePullOnce complete: ${r}`);
        } catch (e) {
          logError("forcePullOnce failed", e);
        }
      })();
    } else {
      const syncOnStartup = getPref("syncOnStartup");
      if (syncOnStartup) {
        engine.scheduleSync();
      }
    }
    engine.startPeriodicSync();
    log(`Restored ${restoredCount}/${configs.length} provider(s)`);
  }
}

/**
 * Sign in at startup. Never opens the sign-in page, and a failure keeps the
 * connection, so being offline at login heals on the next sync.
 */
async function signIn(provider: CloudProvider, key: string): Promise<void> {
  try {
    await provider.authenticate();
  } catch (err) {
    logError(`${key} is not signed in yet`, err);
    connectionNotice(key, err);
  }
}

/** Restore a single provider connection */
async function restoreSingleProvider(
  engine: SyncEngine,
  config: ProviderConnectionConfig,
): Promise<void> {
  const providerType = config.type as ProviderType;

  if (isWebDAVProvider(providerType)) {
    const { url, username } = webdavSettings(config.key);
    log(`WebDAV restore (${config.key}): url=${url ? "set" : "empty"}, username=${username ? "set" : "empty"}`);
    if (!url || !username) {
      log(`WebDAV config incomplete for ${config.key}, skipping`);
      return;
    }
    const provider = new WebDAVProvider(config.key);
    log(`WebDAV restore: authenticating to ${url}...`);
    await signIn(provider, config.key);
    engine.addProvider(config.key, provider, config.cloudFolder);
    log(`WebDAV provider restored: ${config.key}`);
  } else {
    // OAuth providers (google-drive, dropbox, pcloud)
    const provider = createProvider(providerType);
    await signIn(provider, config.key);
    engine.addProvider(config.key, provider, config.cloudFolder);
    log(`${config.key} provider restored from saved config`);
  }
}

function onShutdown() {
  shuttingDown = true;
  syncEngine?.stop();
  disposeCredentials();
  transferMonitor.dispose();
  closeProgressWindow();
  closeConflictsWindow();
  changeTracker?.unregister();
  for (const win of Array.from(windows.keys())) removeUI(win);
  closeAddonWindows();
  if (prefPaneID) {
    try { Zotero.PreferencePanes.unregister(prefPaneID); } catch { /* already gone */ }
    prefPaneID = null;
  }

  changeTracker = null;
  stateManager = null;
  syncEngine = null;
  replica = null;

  log("Plugin shutdown");
  // The next load must not mistake this stopped instance for itself.
  delete (Zotero as any).ZotCloud;
}

function onMainWindowLoad(win: { window: Window }) {
  try {
    log("onMainWindowLoad called");
    // Before startup has finished, onStartup sets every window up itself.
    if ((Zotero.ZotCloud as any)?.initPreferences) setupUI(win.window);
  } catch (err) {
    Zotero.log("[ZotCloud] onMainWindowLoad FAILED: " + String(err), "error");
  }
}

function onMainWindowUnload({ window: win }: { window: Window }) {
  removeUI(win);
}

function removeUI(win: Window): void {
  try {
    windows.get(win)?.();
  } catch (err) {
    log(`Could not remove the UI of a window: ${err}`);
  }
  windows.delete(win);
}

/** Set up all UI elements in one main window */
function setupUI(win: Window) {
  if (windows.has(win)) return; // already set up

  const doc = win.document;
  // Anything left by an earlier load that could not clean up after itself.
  doc.querySelectorAll('[id^="zotcloud-"]').forEach(element => element.remove());
  let removeToolbar = () => {};
  windows.set(win, () => {
    removeToolbar();
    doc.querySelectorAll('[id^="zotcloud-menu-"]').forEach(element => element.remove());
  });

  // --- Menu items (raw DOM, no toolkit dependency) ---
  const menuTools = doc.getElementById("menu_ToolsPopup");
  if (!menuTools) {
    log("menu_ToolsPopup not found");
  } else {
    // Sync Now
    const syncItem = doc.createElementNS(
      "http://www.mozilla.org/keymaster/gatekeeper/there.is" +
        ".only.xul",
      "menuitem",
    );
    syncItem.id = "zotcloud-menu-sync";
    syncItem.setAttribute("label", tr("zotcloud-menu-sync"));
    // A click, so a locked password store may ask for its password
    syncItem.addEventListener("command", () =>
      unlockStore().then(() => syncEngine?.syncNow({ manual: true })));
    menuTools.appendChild(syncItem);

    // Transfer progress — the only way (with the toolbar button) to open it
    const progressItem = doc.createElementNS(
      "http://www.mozilla.org/keymaster/gatekeeper/there.is" +
        ".only.xul",
      "menuitem",
    );
    progressItem.id = "zotcloud-menu-progress";
    progressItem.setAttribute("label", tr("zotcloud-menu-progress"));
    progressItem.addEventListener("command", () => openProgressWindow());
    menuTools.appendChild(progressItem);

    const conflictsItem = doc.createElementNS(
      "http://www.mozilla.org/keymaster/gatekeeper/there.is" +
        ".only.xul",
      "menuitem",
    );
    conflictsItem.id = "zotcloud-menu-conflicts";
    conflictsItem.setAttribute("label", tr("zotcloud-menu-conflicts"));
    conflictsItem.addEventListener("command", () => openConflictsWindow());
    menuTools.appendChild(conflictsItem);

    // Force Full Sync
    const forceSyncItem = doc.createElementNS(
      "http://www.mozilla.org/keymaster/gatekeeper/there.is" +
        ".only.xul",
      "menuitem",
    );
    forceSyncItem.id = "zotcloud-menu-force-sync";
    forceSyncItem.setAttribute("label", tr("zotcloud-menu-force-sync"));
    forceSyncItem.addEventListener("command", () => {
      syncEngine?.forceFullSync()
        // It may finish long after the click, so report without a popup.
        .then((summary) => {
          const outcome = actionOutcome(summary || "Force full sync completed");
          if (outcome.ok) {
            transferMonitor.clearNotice("force-sync");
            transferMonitor.record("info", outcome.text);
          } else {
            transferMonitor.notice("force-sync", outcome.text);
          }
        })
        .catch((err) => {
          transferMonitor.notice("force-sync", tr("zotcloud-force-failed", { error: errorMessage(err) }));
        });
    });
    menuTools.appendChild(forceSyncItem);

    // Cloud Browser
    const browserItem = doc.createElementNS(
      "http://www.mozilla.org/keymaster/gatekeeper/there.is" +
        ".only.xul",
      "menuitem",
    );
    browserItem.id = "zotcloud-menu-browser";
    browserItem.setAttribute("label", tr("zotcloud-menu-browser"));
    browserItem.addEventListener("command", () => {
      const win = Zotero.getMainWindow();
      let browserUrl = "chrome://zotcloud/content/browser.html";
      const params = new URLSearchParams();

      // Check active connections in sync engine
      const connections = syncEngine?.getConnections() || [];
      if (connections.length > 0) {
        const first = connections[0];
        const isWebDAV = first.key.startsWith("webdav") || first.key.startsWith("pcloud-webdav");
        if (isWebDAV) {
          // WebDAV: the browser fetches the login itself, see getWebDAVLogin
          params.set("webdav", first.key);
          const folder = first.cloudFolder;
          if (folder && folder !== "/ZotCloud") params.set("folder", folder);
        } else {
          // OAuth provider: pass provider key — browser uses syncEngine API
          params.set("provider", first.key);
        }
      }

      const qs = params.toString();
      if (qs) browserUrl += "?" + qs;
      win.open(
        browserUrl,
        "zotcloud-browser",
        "chrome,centerscreen,resizable,width=1200,height=800",
      );
    });
    menuTools.appendChild(browserItem);

    // Settings
    const settingsItem = doc.createElementNS(
      "http://www.mozilla.org/keymaster/gatekeeper/there.is" +
        ".only.xul",
      "menuitem",
    );
    settingsItem.id = "zotcloud-menu-settings";
    settingsItem.setAttribute("label", tr("zotcloud-menu-settings"));
    settingsItem.addEventListener("command", () => {
      Zotero.getMainWindow().openDialog(
        "chrome://zotcloud/content/preferences.xhtml",
        "zotcloud-settings",
        "chrome,centerscreen,resizable,width=620,height=600",
        { Zotero, ZotCloud: Zotero.ZotCloud },
      );
    });
    menuTools.appendChild(settingsItem);

    log("Menu items registered");
  }

  // --- Toolbar badge ---
  try {
    removeToolbar = initToolbar(win);
  } catch (err) {
    Zotero.log("[ZotCloud] initToolbar failed: " + String(err), "error");
  }

  log("UI setup complete");
}

export { onStartup, onShutdown, onMainWindowLoad, onMainWindowUnload };
