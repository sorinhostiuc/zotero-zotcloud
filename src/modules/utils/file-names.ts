/** File names that are valid on every system, and names from the cloud made safe for this one. */

/** Characters forbidden in file/folder names on most OSes */
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;
/** Windows keeps these for devices, with any extension. */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
/** Below the usual limit of 255, with room for a suffix. */
const MAX_NAME_BYTES = 200;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** Shorten to a number of UTF-8 bytes, keeping a normal extension. */
function shorten(name: string, maxBytes: number): string {
  if (byteLength(name) <= maxBytes) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
  let base = Array.from(ext ? name.slice(0, dot) : name);
  while (base.length && byteLength(base.join("") + ext) > maxBytes) base = base.slice(0, -1);
  return base.join("").trimEnd() + ext;
}

/** Sanitize a string for use in file/folder names */
export function sanitize(s: string): string {
  const name = shorten(s.replace(FORBIDDEN, "").trim(), MAX_NAME_BYTES).replace(/[. ]+$/, "");
  if (!name) return "Unknown";
  return RESERVED.test(name) ? `_${name}` : name;
}

/** Name for a file from the cloud on this computer: unchanged whenever the system accepts it. */
export function localFileName(name: string, isWindows: boolean): string {
  const base = (name || "").split(isWindows ? /[/\\]/ : "/").pop()!.replace(/\0/g, "");
  if (!base || base === "." || base === "..") return "file";
  if (!isWindows) return byteLength(base) <= 255 ? base : shorten(base, MAX_NAME_BYTES);
  // Windows counts UTF-16 units, not bytes.
  const valid = base.replace(FORBIDDEN, "_").replace(/[. ]+$/, "");
  const usable = RESERVED.test(valid) ? `_${valid}` : valid || "file";
  return usable.length <= 255 ? usable : shorten(usable, MAX_NAME_BYTES);
}
