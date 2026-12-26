/**
 * Making a stopped or replaced copy of ZotCloud harmless.
 *
 * Zotero applies an update inside the running application, so code from the
 * previous version can still have timers, a debounced sync or a transfer in
 * flight. It cannot be edited, but its objects can be reached.
 */
import { TransferCancelledError } from "../core/transfer-monitor";

/** Every method through which a provider talks to its server. */
export const PROVIDER_REQUESTS = [
  "authenticate", "refreshToken", "upload", "download", "delete", "list",
  "mkdir", "move", "copy", "getFileInfo", "exists", "getQuota",
  "readVersioned", "writeVersioned",
  // The private methods a running call makes its next request through. Sealing
  // only the public ones would let an upload already under way carry on.
  "rawRequest", "propfind", "propfindQuota", "ensureDirectory", // WebDAV
  "apiRequest", "store", "uploadResumable", // Google Drive
  "api", "request", "get", "send", "put", // Dropbox, pCloud
  "uploadFile", "downloadFile", "ensureAuth", "detectDatacenter",
];

/**
 * Refuse all further requests of this provider instance. disconnect() stays.
 *
 * A call already under way keeps running, so three things stop its next
 * request: the methods it goes through are replaced, the token it would sign
 * with is dropped, and `sealed` is there for a request that needs neither
 * (a download link).
 */
export function sealProvider(provider: any): void {
  if (!provider) return;
  provider.sealWith?.(sealProvider); // the one behind a gate as well
  provider.sealed = true;
  if ("token" in provider) provider.token = null; // only in memory
  for (const name of PROVIDER_REQUESTS) {
    if (typeof provider[name] === "function") {
      provider[name] = async () => { throw new TransferCancelledError(); };
    }
  }
  // Called without await, just before the retry of a rejected WebDAV request.
  if (typeof provider.buildDigestAuth === "function") {
    provider.buildDigestAuth = () => { throw new TransferCancelledError(); };
  }
}

/** Close the windows an instance of the add-on opened (settings, browser, progress). */
export function closeAddonWindows(): void {
  try {
    for (const win of Array.from(Services.wm.getEnumerator(null)) as any[]) {
      if (String(win.location?.href).startsWith("chrome://zotcloud/")) win.close();
    }
  } catch { /* no window service */ }
}

/**
 * Shut down an older instance found at Zotero.ZotCloud, including 0.1.11,
 * which neither deletes itself nor stops everything it started.
 */
export function retireInstance(old: any): void {
  const attempt = (step: () => void) => {
    try { step(); } catch (err) { Zotero.debug(`[ZotCloud] retiring the old instance: ${err}`); }
  };
  const engine = old?.syncEngine;
  attempt(() => old?.hooks?.onShutdown?.()); // harmless if it already ran
  attempt(() => old?.changeTracker?.unregister());
  if (engine) {
    attempt(() => engine.stop());
    // A pending debounced sync calls this.syncNow() when it fires.
    for (const name of ["syncNow", "forceFullSync", "pushToCloud", "pullFromCloud", "initialSync", "deleteAllCloudData"]) {
      engine[name] = async () => {};
    }
    for (const name of ["scheduleSync", "startPeriodicSync", "saveConnectionState"]) {
      engine[name] = () => {};
    }
    attempt(() => {
      for (const conn of engine.connections || []) sealProvider(conn.provider);
      sealProvider(engine.provider);
    });
  }
  closeAddonWindows();
}
