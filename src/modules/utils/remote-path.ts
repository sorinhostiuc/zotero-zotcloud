/** Rules for paths in the cloud (contract 3). */

function segments(path: string): string[] {
  if (path.includes("\0")) throw new Error("Invalid cloud path: it contains a NUL character");
  const parts = path.split("/").filter(Boolean);
  // "." and ".." are resolved by servers and by Gecko: they would leave the folder.
  if (parts.some(p => p === "." || p === "..")) {
    throw new Error(`Invalid cloud path "${path}": "." and ".." are not allowed`);
  }
  return parts;
}

/** Provider boundary: one leading slash, no empty or dot segments. "/" stays "/". */
export function cleanRemotePath(path: string): string {
  return "/" + segments(path).join("/");
}

/** For delete(): never the root, which would remove everything. */
export function deletablePath(path: string): string {
  const clean = cleanRemotePath(path);
  if (clean === "/") throw new Error("Refusing to delete the root of the cloud storage");
  return clean;
}

/** The cloud folder chosen by the user. It must never be the root of the storage. */
export function normalizeCloudFolder(folder: string): string {
  const trimmed = (folder || "").trim();
  if (trimmed.includes("\\")) {
    throw new Error(`Invalid cloud folder "${folder}": use "/" between folder names`);
  }
  const parts = segments(trimmed);
  if (parts.length === 0) {
    throw new Error("Choose a folder for ZotCloud, such as /ZotCloud: the root of the storage cannot be used");
  }
  return "/" + parts.join("/");
}

/** Check a relative path read from a cloud manifest; returns it unchanged. */
export function safeRelative(path: string): string {
  if (
    typeof path !== "string" || path === "" ||
    path.startsWith("/") || path.includes("\\") || path.includes("\0") ||
    path.split("/").some(p => p === "" || p === "." || p === "..")
  ) {
    throw new Error(`Unsafe path in the cloud data: ${JSON.stringify(path)}`);
  }
  return path;
}
