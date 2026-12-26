import { CloudProvider } from "../providers/provider";
import { AttachmentManifest, MANIFEST_PATH } from "./attachment-manifest";
import { query, transaction } from "./store";

/** A file goes only this long after this computer first saw its mark. */
export const CLEANUP_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
/** Clocks may differ this much. */
const MAX_DIFFERENCE_MS = 24 * 60 * 60 * 1000;
/** A clock that is corrected by less did not go backwards. */
const JITTER_MS = 5 * 60 * 1000;

interface Times {
  local: number;
  server: number;
}

/** No statement about ages is possible now. Nothing may be removed. */
export class UncertainClockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UncertainClockError";
  }
}

/** Identify a mark. A file that is used again and marked once more has a new one. */
export const contentMark = (hash: string, entry: { cleanupAt?: string; cleanupBy?: string }): string =>
  entry.cleanupAt ? JSON.stringify([hash, entry.cleanupAt, entry.cleanupBy || ""]) : "";
export const copyMark = (hash: string, path: string, at: string): string => JSON.stringify([hash, path, at]);

function marksOf(files: AttachmentManifest["files"]): Set<string> {
  const marks = new Set<string>();
  for (const [hash, entry] of Object.entries(files)) {
    if (entry.cleanupAt) marks.add(contentMark(hash, entry));
    for (const [path, at] of Object.entries(entry.oldPaths || {})) marks.add(copyMark(hash, path, at));
  }
  return marks;
}

/**
 * How long this computer has known each removal mark. The time inside a mark
 * was written by another computer, whose clock may be wrong, so it only
 * identifies the mark. The age is counted from when it was first seen here, by
 * the clock of this computer and by the clock of the cloud service, and both
 * have to say that it is old enough.
 */
export class MarkAges {
  private constructor(
    private connection: string, private now: Times, private seen: Map<string, Times>,
  ) {}

  static async open(connection: string, provider: CloudProvider, folder: string): Promise<MarkAges> {
    const server = await provider.serverTime?.(`${folder}/${MANIFEST_PATH}`) ?? null;
    const now = { local: Date.now(), server: server ?? NaN };
    if (server === null || Number.isNaN(server)) {
      throw new UncertainClockError("The cloud service does not report its time, so the age of the removal marks cannot be checked. Nothing was removed.");
    }
    if (Math.abs(now.local - now.server) > MAX_DIFFERENCE_MS) {
      throw new UncertainClockError("The clock of this computer and the clock of the cloud service differ by more than a day. " +
        "Nothing was removed. Correct the clock, then try again.");
    }
    const [last] = await query("SELECT localTime, serverTime FROM cleanupClock WHERE connection = ?", [connection]);
    const backwards = last && (now.local < last.localTime - JITTER_MS || now.server < last.serverTime - JITTER_MS);
    await transaction(async () => {
      if (backwards) await query("DELETE FROM cleanupMarks WHERE connection = ?", [connection]);
      await query("INSERT OR REPLACE INTO cleanupClock (connection, localTime, serverTime) VALUES (?, ?, ?)",
        [connection, now.local, now.server]);
    });
    if (backwards) {
      throw new UncertainClockError("A clock went backwards since the last cleanup. Nothing was removed, and the waiting time of marked files starts again.");
    }
    const rows = await query("SELECT mark, localTime, serverTime FROM cleanupMarks WHERE connection = ?", [connection]);
    return new MarkAges(connection, now, new Map(rows.map(r => [r.mark, { local: r.localTime, server: r.serverTime }])));
  }

  /** Start counting for new marks; forget those that are gone. */
  async observe(files: AttachmentManifest["files"]): Promise<void> {
    const marks = marksOf(files);
    const added = Array.from(marks).filter(mark => !this.seen.has(mark));
    const gone = Array.from(this.seen.keys()).filter(mark => !marks.has(mark));
    if (!added.length && !gone.length) return;
    await transaction(async () => {
      for (const mark of added) {
        await query("INSERT OR REPLACE INTO cleanupMarks (connection, mark, localTime, serverTime) VALUES (?, ?, ?, ?)",
          [this.connection, mark, this.now.local, this.now.server]);
      }
      for (const mark of gone) await query("DELETE FROM cleanupMarks WHERE connection = ? AND mark = ?", [this.connection, mark]);
    });
    for (const mark of added) this.seen.set(mark, { ...this.now });
    for (const mark of gone) this.seen.delete(mark);
  }

  isDue(mark: string): boolean {
    const first = this.seen.get(mark);
    return !!first && this.now.local - first.local >= CLEANUP_GRACE_MS && this.now.server - first.server >= CLEANUP_GRACE_MS;
  }

  /** By the clock of the service. */
  dueAt(mark: string): string | undefined {
    const first = this.seen.get(mark);
    return first && new Date(first.server + CLEANUP_GRACE_MS).toISOString();
  }
}
