import { CloudGate, gated } from "../providers/cloud-gate";
import { WebDAVProvider, webdavSettings } from "../providers/webdav";
import { normalizeCloudFolder } from "../utils/remote-path";
import type { SyncEngine } from "../core/sync-engine";

/**
 * The folder typed in the Cloud Browser's own WebDAV form, behind a gate like
 * any other. A folder that ZotCloud is connected to is shown through that
 * connection, which also has its passphrase.
 */
export async function openWebDAVFolder(
  engine: SyncEngine | null, login: { url: string; username: string; password: string; folder: string },
): Promise<CloudGate> {
  const folder = normalizeCloudFolder(login.folder || "/ZotCloud");
  const provider = new WebDAVProvider("webdav");
  provider.configure(login.url, login.username, login.password); // for this object only
  await provider.authenticate();
  const connected = engine?.getConnections().find((conn) => {
    if (!conn.key.includes("webdav") || normalizeCloudFolder(conn.cloudFolder) !== folder) return false;
    const saved = webdavSettings(conn.key);
    return saved.url === provider.getUrl() && saved.username === login.username;
  });
  return connected?.provider || gated(provider, "browser", folder);
}
