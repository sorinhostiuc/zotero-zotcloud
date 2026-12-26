import { log, logError } from "../utils/logger";

/**
 * TransferMonitor is the single source of truth for transfer progress, the
 * journal, failures and cancellation. It holds state only: it never opens,
 * shows, focuses or activates a window. The toolbar badge and the progress
 * window (opened solely by the user) subscribe to it.
 */

/** Thrown when the user cancels; never reported as a sync error. */
export class TransferCancelledError extends Error {
  constructor(message = "Transfers cancelled") {
    super(message);
    this.name = "TransferCancelledError";
  }
}

/** Minimal cancellation token (AbortController is not available to plugins). */
export class CancelToken {
  private _cancelled = false;
  private callbacks = new Set<() => void>();

  get cancelled(): boolean {
    return this._cancelled;
  }

  /** Register a callback; returns a function that unregisters it. */
  onCancel(callback: () => void): () => void {
    if (this._cancelled) {
      callback();
      return () => {};
    }
    this.callbacks.add(callback);
    return () => this.callbacks.delete(callback);
  }

  cancel(): void {
    if (this._cancelled) return;
    this._cancelled = true;
    for (const callback of Array.from(this.callbacks)) {
      try { callback(); } catch { /* one listener must not block the others */ }
    }
    this.callbacks.clear();
  }

  /** A token cancelled together with this one, or alone. Call release() when done. */
  child(): { token: CancelToken; release: () => void } {
    const token = new CancelToken();
    return { token, release: this.onCancel(() => token.cancel()) };
  }

  throwIfCancelled(): void {
    if (this._cancelled) throw new TransferCancelledError();
  }
}

export interface ActiveTransfer {
  /** For cancelFile(). */
  id: number;
  name: string;
  percent: number;
  cancellable: boolean;
}

export interface JournalEntry {
  time: number;
  level: "info" | "error";
  text: string;
}

export interface TransferNotice {
  text: string;
  count: number;
  /** Information, not a problem. */
  info?: boolean;
}

export interface TransferState {
  /** Label of the current run ("Downloading attachments"), empty when idle. */
  label: string;
  done: number;
  total: number;
  cancellable: boolean;
  paused: boolean;
  active: ActiveTransfer[];
  failures: Array<{ key: string; text: string }>;
  notices: TransferNotice[];
  journal: JournalEntry[];
}

const JOURNAL_LIMIT = 500;
const NOTIFY_INTERVAL_MS = 250;

export class TransferMonitor {
  private label = "";
  private done = 0;
  private total = 0;
  private cancellable = false;
  private nextId = 1;
  private active = new Map<number, ActiveTransfer>();
  private cancellers = new Map<number, () => void>();
  private failures = new Map<string, string>();
  private notices = new Map<string, TransferNotice>();
  private journal: JournalEntry[] = [];
  private listeners = new Set<() => void>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;

  /** Set by cancel(); automatic syncs stay off until resume(). */
  paused = false;
  token = new CancelToken();

  // --- Runs and files ---

  beginRun(label: string, total: number, cancellable: boolean): void {
    this.label = label;
    this.total = total;
    this.done = 0;
    this.cancellable = cancellable;
    this.record("info", `${label}: ${total} file(s)`);
  }

  endRun(): void {
    if (!this.label) return;
    this.record("info", `${this.label}: finished ${this.done}/${this.total}`);
    this.label = "";
    this.cancellable = false;
    this.changed();
  }

  /** Count a file that needed no transfer. */
  skipFile(): void {
    this.done++;
    this.changed();
  }

  /** onCancel makes this file cancellable on its own, with cancelFile(). */
  startFile(name: string, onCancel?: () => void): number {
    const id = this.nextId++;
    this.active.set(id, { id, name, percent: 0, cancellable: !!onCancel });
    if (onCancel) this.cancellers.set(id, onCancel);
    this.changed();
    return id;
  }

  progressFile(id: number, loaded: number, total: number): void {
    const file = this.active.get(id);
    if (!file || total <= 0) return;
    file.percent = Math.min(100, Math.round((loaded / total) * 100));
    this.changed();
  }

  /** key identifies the file across runs, so a later success clears its failure. */
  finishFile(id: number, key: string, error?: string): void {
    const name = this.active.get(id)?.name || key;
    this.active.delete(id);
    this.cancellers.delete(id);
    this.done++;
    if (error) {
      this.failures.set(key, `${name}: ${error}`);
      this.record("error", `${name}: ${error}`);
    } else {
      this.failures.delete(key);
      this.record("info", `${name}: done`);
    }
  }

  /** Drop an unfinished file (cancelled) without counting it. */
  abandonFile(id: number): void {
    this.active.delete(id);
    this.cancellers.delete(id);
    this.changed();
  }

  setFailure(key: string, text: string): void {
    this.failures.set(key, text);
    this.changed();
  }

  clearFailure(key: string): void {
    if (this.failures.delete(key)) this.changed();
  }

  // --- Notices: authentication, conflicts, sync errors ---

  /** Repeating the same notice only bumps its counter. */
  notice(key: string, text: string, info = false): void {
    const existing = this.notices.get(key);
    if (existing && existing.text === text) {
      existing.count++;
      this.changed();
      return;
    }
    this.notices.set(key, info ? { text, count: 1, info } : { text, count: 1 });
    this.record(info ? "info" : "error", text);
  }

  clearNotice(key: string): void {
    if (this.notices.delete(key)) this.changed();
  }

  record(level: JournalEntry["level"], text: string): void {
    this.journal.push({ time: Date.now(), level, text });
    if (this.journal.length > JOURNAL_LIMIT) {
      this.journal.splice(0, this.journal.length - JOURNAL_LIMIT);
    }
    if (level === "error") logError(text);
    else log(text);
    this.changed();
  }

  // --- Cancellation ---

  /** Stop the current transfers and pause automatic syncing. */
  cancel(): void {
    if (this.paused) return;
    this.paused = true;
    this.record("info", "Cancelled by user; automatic sync paused");
    this.token.cancel();
  }

  /** Stop one file. The others go on, and it waits for Retry failed. */
  cancelFile(id: number): boolean {
    const cancel = this.cancellers.get(id);
    if (!cancel) return false;
    this.cancellers.delete(id);
    cancel();
    return true;
  }

  resume(): void {
    if (this.token.cancelled) this.token = new CancelToken();
    if (!this.paused) return;
    this.paused = false;
    this.record("info", "Resumed");
  }

  /** Plugin shutdown: abort transfers and drop every subscriber. */
  dispose(): void {
    this.paused = true; // a debounced sync may still fire
    this.token.cancel();
    this.listeners.clear();
    if (this.notifyTimer !== null) clearTimeout(this.notifyTimer);
    this.notifyTimer = null;
  }

  // --- Observation ---

  getState(): TransferState {
    return {
      label: this.label,
      done: this.done,
      total: this.total,
      cancellable: this.cancellable,
      paused: this.paused,
      active: Array.from(this.active.values(), file => ({ ...file })),
      failures: Array.from(this.failures, ([key, text]) => ({ key, text })),
      notices: Array.from(this.notices.values(), notice => ({ ...notice })),
      journal: this.journal.slice(),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Coalesce updates so hundreds of files cannot flood the UI thread. */
  private changed(): void {
    if (this.notifyTimer !== null || this.listeners.size === 0) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const listener of Array.from(this.listeners)) {
        try {
          listener();
        } catch (err) {
          this.listeners.delete(listener); // e.g. its window is gone
          logError("Transfer listener removed", err);
        }
      }
    }, NOTIFY_INTERVAL_MS);
  }
}

export const transferMonitor = new TransferMonitor();
