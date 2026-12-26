import { query } from "./store";
import { generateUUID } from "../utils/uuid";

/**
 * Journal of the operations that can remove cloud files. An operation is
 * written here before its first request and after every step; one found here
 * that is not running was interrupted by a crash, a cancel or an error.
 */
export type OperationKind = "push" | "cleanup" | "delete";

export interface OwnedFile {
  /** Full remote path. */
  path: string;
  size: number;
  etag?: string;
}

export interface OperationData {
  folder: string;
  /** Files this operation has added. Safe to remove while phase is "uploading". */
  created: string[];
  /** Files the user agreed to remove, exactly as they were at that time. */
  remove: OwnedFile[];
  /** Manifest entries whose files are among `remove`. */
  removeHashes: string[];
  /** Delete only: versions of the two lists. If one changes, the folder is in use again. */
  lists?: { attachments: string | null; manifest: string | null };
}

export interface Operation {
  id: string;
  kind: OperationKind;
  connection: string;
  /** uploading: nothing old was touched. removing: the new state is complete. */
  phase: "uploading" | "removing";
  data: OperationData;
  startedAt: number;
}

const running = new Set<string>();

export class OperationJournal {
  static async begin(kind: OperationKind, connection: string, data: OperationData): Promise<Operation> {
    const op: Operation = {
      id: generateUUID(), kind, connection, data, startedAt: Date.now(),
      phase: kind === "push" ? "uploading" : "removing",
    };
    running.add(op.id);
    await query("INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?)",
      [op.id, kind, connection, op.phase, JSON.stringify(data), op.startedAt, op.startedAt]);
    return op;
  }

  static async save(op: Operation): Promise<void> {
    await query("UPDATE operations SET phase = ?, data = ?, updatedAt = ? WHERE id = ?",
      [op.phase, JSON.stringify(op.data), Date.now(), op.id]);
  }

  /** Completed or abandoned. */
  static async finish(op: Operation): Promise<void> {
    await query("DELETE FROM operations WHERE id = ?", [op.id]);
    running.delete(op.id);
  }

  /** It stopped early and stays in the journal. */
  static release(op: Operation): void {
    running.delete(op.id);
  }

  static claim(op: Operation): void {
    running.add(op.id);
  }

  static async interrupted(): Promise<Operation[]> {
    return (await query("SELECT * FROM operations ORDER BY startedAt"))
      .filter(r => !running.has(r.id))
      .map(r => ({
        id: r.id, kind: r.kind, connection: r.connection, phase: r.phase,
        data: JSON.parse(r.data), startedAt: r.startedAt,
      }));
  }
}
