import { breathe } from "../../utils/breathe";
import { EntityState } from "./conflict-resolver";
import { query, transaction } from "./store";
import { ConflictRecord } from "./types";

/**
 * Local sync state: the last known version of every entity, what each
 * connection still has to receive, which of its files have been applied, and
 * conflicts with both full versions.
 *
 * It is the only place that knows which local edits and deletions are still
 * unsent. If it is lost, every connection is compared with the cloud as at the
 * first connect (see Replica.open): what differs is sent or becomes a conflict,
 * and what was erased here without being sent comes back.
 */

interface Row {
  rev: number;
  /** undefined = as before. */
  waiting?: boolean;
  state: EntityState;
}

export interface PendingEntity {
  id: string;
  rev: number;
  state: EntityState;
}

const CHUNK = 400;

export class SyncStore {
  private rev = 0;
  /** Written but not flushed yet; every read looks here first. */
  private unsaved = new Map<string, Row>();
  private unsavedOutbox = new Map<string, Set<string>>();
  private unsavedConflicts = new Map<string, ConflictRecord>();
  private flushing: Promise<unknown> = Promise.resolve();

  static async open(): Promise<SyncStore> {
    const store = new SyncStore();
    store.rev = Number((await query("SELECT MAX(rev) AS rev FROM entity"))[0]?.rev) || 0;
    return store;
  }

  // --- Entities ---

  async get(id: string): Promise<EntityState | undefined> {
    return (await this.getMany([id])).get(id);
  }

  async getMany(ids: string[]): Promise<Map<string, EntityState>> {
    const result = new Map<string, EntityState>();
    const missing: string[] = [];
    for (const id of ids) {
      const row = this.unsaved.get(id);
      if (row) result.set(id, row.state);
      else missing.push(id);
    }
    for (let i = 0; i < missing.length; i += CHUNK) {
      const part = missing.slice(i, i + CHUNK);
      const rows = await query(`SELECT id, data FROM entity WHERE id IN (${part.map(() => "?").join(",")})`, part);
      for (const row of rows) result.set(row.id, JSON.parse(row.data));
    }
    return result;
  }

  /** Buffered; call flush() before anything that relies on it being saved. */
  put(id: string, state: EntityState, waiting?: boolean): void {
    this.unsaved.set(id, { rev: ++this.rev, waiting: waiting ?? this.unsaved.get(id)?.waiting, state });
  }

  async allIds(): Promise<string[]> {
    await this.flush();
    return (await query("SELECT id FROM entity")).map(row => row.id);
  }

  /** Entities that are not in the library as they should be. */
  async waitingIds(): Promise<string[]> {
    await this.flush();
    return (await query("SELECT id FROM entity WHERE waiting = 1")).map(row => row.id);
  }

  flush(): Promise<void> {
    const run = this.flushing.then(() => this.write());
    this.flushing = run.catch(() => {});
    return run;
  }

  private async write(): Promise<void> {
    if (!this.unsaved.size && !this.unsavedOutbox.size && !this.unsavedConflicts.size) return;
    const entities = [...this.unsaved]; // they stay readable until they are saved
    const conflicts = [...this.unsavedConflicts];
    const outbox = this.unsavedOutbox;
    this.unsavedOutbox = new Map();
    try {
      await transaction(async () => {
        for (const [id, row] of entities) {
          const waiting = row.waiting === undefined ? null : Number(row.waiting);
          await query(
            `INSERT OR REPLACE INTO entity (id, rev, waiting, data)
             VALUES (?, ?, COALESCE(?, (SELECT waiting FROM entity WHERE id = ?), 0), ?)`,
            [id, row.rev, waiting, id, JSON.stringify(row.state)]);
        }
        for (const [conn, ids] of outbox) {
          for (const id of ids) await query("INSERT OR IGNORE INTO outbox (conn, id) VALUES (?, ?)", [conn, id]);
        }
        for (const [id, conflict] of conflicts) {
          await query("INSERT OR REPLACE INTO conflict (id, entity, status, created, data) VALUES (?, ?, ?, ?, ?)",
            [id, conflict.entity, conflict.status, conflict.createdAt, JSON.stringify(conflict)]);
        }
      });
    } catch (err) {
      for (const [conn, ids] of outbox) for (const id of ids) this.enqueue(id, [conn]);
      throw err;
    }
    for (const [id, row] of entities) if (this.unsaved.get(id) === row) this.unsaved.delete(id);
    for (const [id, conflict] of conflicts) if (this.unsavedConflicts.get(id) === conflict) this.unsavedConflicts.delete(id);
  }

  // --- What each connection still has to receive ---

  enqueue(id: string, conns: Iterable<string>): void {
    for (const conn of conns) {
      let ids = this.unsavedOutbox.get(conn);
      if (!ids) this.unsavedOutbox.set(conn, ids = new Set());
      ids.add(id);
    }
  }

  async dequeue(id: string, conn: string): Promise<void> {
    await this.flush();
    await query("DELETE FROM outbox WHERE conn = ? AND id = ?", [conn, id]);
  }

  async queuedIds(conn: string): Promise<string[]> {
    await this.flush();
    return (await query("SELECT id FROM outbox WHERE conn = ?", [conn])).map(row => row.id);
  }

  async pending(conn: string): Promise<PendingEntity[]> {
    await this.flush();
    const rows = await query(
      `SELECT e.id AS id, e.rev AS rev, e.data AS data FROM outbox o
       JOIN entity e ON e.id = o.id WHERE o.conn = ? ORDER BY e.rev`, [conn]);
    const pending: PendingEntity[] = [];
    for (const row of rows) {
      await breathe();
      pending.push({ id: row.id, rev: row.rev, state: JSON.parse(row.data) });
    }
    return pending;
  }

  /** Published. Entities changed again in the meantime stay queued. */
  async published(conn: string, entries: Array<{ id: string; rev: number }>): Promise<void> {
    await this.flush();
    await transaction(async () => {
      for (const { id, rev } of entries) {
        await query(
          "DELETE FROM outbox WHERE conn = ? AND id = ? AND NOT EXISTS (SELECT 1 FROM entity WHERE id = ? AND rev > ?)",
          [conn, id, id, rev]);
      }
    });
  }

  async pendingCount(): Promise<number> {
    await this.flush();
    return Number((await query("SELECT COUNT(DISTINCT id) AS n FROM outbox"))[0]?.n) || 0;
  }

  // --- Files of a connection already applied ---

  async applied(conn: string): Promise<Set<string>> {
    return new Set((await query("SELECT name FROM applied WHERE conn = ?", [conn])).map(row => row.name));
  }

  /** Saves the entities first: a file is applied only once its content is safe. */
  async markApplied(conn: string, names: string[]): Promise<void> {
    await this.flush();
    if (!names.length) return;
    await transaction(async () => {
      for (const name of names) await query("INSERT OR IGNORE INTO applied (conn, name) VALUES (?, ?)", [conn, name]);
    });
  }

  /** Start over with a connection, for example with another cloud folder. */
  async forgetConnection(conn: string): Promise<void> {
    await this.flush();
    await transaction(async () => {
      await query("DELETE FROM outbox WHERE conn = ?", [conn]);
      await query("DELETE FROM applied WHERE conn = ?", [conn]);
      for (const name of ["published", "upgraded", "snapshot", "files"]) {
        await query("DELETE FROM meta WHERE name = ?", [`${name}:${conn}`]);
      }
    });
  }

  // --- Small values ---

  async getMeta<T>(name: string): Promise<T | undefined> {
    const rows = await query("SELECT value FROM meta WHERE name = ?", [name]);
    return rows.length ? JSON.parse(rows[0].value) : undefined;
  }

  async setMeta(name: string, value: unknown): Promise<void> {
    await query("INSERT OR REPLACE INTO meta (name, value) VALUES (?, ?)", [name, JSON.stringify(value)]);
  }

  // --- Conflicts ---

  async conflicts(status: ConflictRecord["status"]): Promise<ConflictRecord[]> {
    await this.flush();
    return (await query("SELECT data FROM conflict WHERE status = ? ORDER BY created DESC", [status]))
      .map(row => JSON.parse(row.data));
  }

  async conflict(id: string): Promise<ConflictRecord | undefined> {
    await this.flush();
    const rows = await query("SELECT data FROM conflict WHERE id = ?", [id]);
    return rows.length ? JSON.parse(rows[0].data) : undefined;
  }

  async openConflict(entity: string): Promise<ConflictRecord | undefined> {
    let found: ConflictRecord | undefined;
    for (const row of await query("SELECT data FROM conflict WHERE entity = ? AND status = 'open'", [entity])) {
      const conflict: ConflictRecord = JSON.parse(row.data);
      if (!this.unsavedConflicts.has(conflict.id)) found = conflict;
    }
    for (const conflict of this.unsavedConflicts.values()) {
      if (conflict.entity === entity && conflict.status === "open") found = conflict;
    }
    return found;
  }

  /** Buffered like put(), so that a conflict and its entity are saved together. */
  saveConflict(conflict: ConflictRecord): void {
    this.unsavedConflicts.set(conflict.id, conflict);
  }
}
