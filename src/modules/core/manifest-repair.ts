/**
 * manifest.json that was only partly written: a computer or a server went off
 * during the upload. Everything after the cut is lost, but nothing in it is
 * unique, so what is complete is kept and the rest comes from the change log.
 */

/** In the order they are written; the first tells our file from an error page. */
const KEYS = ["version", "schemaVersion", "libraryName", "libraryID", "createdAt", "lastModified", "devices",
  "vectorClock", "totalItems", "totalAttachments", "snapshotInterval", "pushId"];

/**
 * The complete values of a manifest that ends too early, {} if there are none.
 * null: this is something else (a login page, an answer of a proxy, a file of
 * another program), and must not be touched.
 */
export function salvageManifest(text: string): Record<string, any> | null {
  if (/^[\s\0]*$/.test(text)) return {}; // empty, or zeros after a power cut
  const body = text.replace(/\0+$/, "");
  const start = /^\s*\{\s*(?:"([^"]*)("?)|$)/.exec(body);
  if (!start) return null;
  const [, key = "", closed = ""] = start;
  if (closed ? !KEYS.includes(key) : !KEYS.some(known => known.startsWith(key))) return null;

  // Every place where a value ends, with what it takes to close the document.
  const ends: Array<[number, string]> = [];
  const open: string[] = [];
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === "\"") inString = false;
    } else if (c === "\"") inString = true;
    else if (c === "{" || c === "[") open.unshift(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      if (open.shift() !== c || !open.length) return null; // damaged in another way, or complete
      ends.push([i + 1, open.join("")]);
    } else if (c === ",") ends.push([i, open.join("")]);
  }
  for (const [end, closing] of ends.reverse()) {
    try {
      return JSON.parse(body.slice(0, end) + closing);
    } catch { /* try an earlier one */ }
  }
  return {};
}
