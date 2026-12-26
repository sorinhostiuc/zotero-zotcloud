import { errorMessage } from "../utils/transfer";

/**
 * Zotero loads only the library that is selected when it starts. Until the
 * others are loaded, their objects throw when they are read or looked up, so
 * everything that touches a library waits here first.
 */
const TYPES = ["collection", "search", "item"];
/** If Zotero's own loading has failed, its promise is never settled. */
const TIMEOUT = 10 * 60_000;

export async function loadLibrary(libraryID: number): Promise<void> {
  const library = (Zotero.Libraries as any).get?.(libraryID);
  for (const type of TYPES) {
    if (!library?.waitForDataLoad || library.getDataLoaded?.(type)) continue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        library.waitForDataLoad(type),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("it is still being loaded")), TIMEOUT);
        }),
      ]);
    } catch (err) {
      throw new Error(`Zotero could not load the library "${library.name || libraryID}": ${errorMessage(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function loadLibraries(libraryIDs: Iterable<number | null>): Promise<void> {
  for (const libraryID of new Set(libraryIDs)) if (libraryID !== null) await loadLibrary(libraryID);
}

export const isUnloaded = (err: unknown): boolean =>
  (err as Error)?.name === "UnloadedDataException" || /UnloadedDataException|not (yet )?loaded/i.test(String(err));

/** What to call an item in a message, also one that cannot be read. */
export function titleOf(item: any): string {
  try {
    return item.getDisplayTitle?.() || item.key;
  } catch {
    return item.key;
  }
}
