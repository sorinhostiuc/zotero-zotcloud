/**
 * SHA-256 of attachment files and buffers.
 */

/** Read this much at a time: a large file must not be held in memory. */
export const HASH_CHUNK_BYTES = 8 * 1024 * 1024;

const toHex = (bytes: ArrayLike<number>) =>
  Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

export async function computeFileHash(filePath: string): Promise<string> {
  // Runs outside the main thread and reads in small pieces.
  if (typeof IOUtils.computeHexDigest === "function") {
    return (await IOUtils.computeHexDigest(filePath, "sha256")).toLowerCase();
  }
  const cryptoHash = (Components as any)?.classes?.["@mozilla.org/security/hash;1"];
  if (!cryptoHash) return computeHash(await IOUtils.read(filePath));
  const hasher = cryptoHash.createInstance(Components.interfaces.nsICryptoHash);
  hasher.init(hasher.SHA256);
  for (let offset = 0; ;) {
    const chunk: Uint8Array = await IOUtils.read(filePath, { offset, maxBytes: HASH_CHUNK_BYTES });
    if (chunk.byteLength > 0) hasher.update(chunk, chunk.byteLength);
    offset += chunk.byteLength;
    if (chunk.byteLength < HASH_CHUNK_BYTES) break;
  }
  const binary: string = hasher.finish(false);
  return toHex(Array.from(binary, c => c.charCodeAt(0)));
}

export async function computeHash(data: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource)));
}
