import { RateLimitError } from "../utils/errors";
import { MAX_WAIT_IN_RUN_MS } from "../utils/transfer";
import { CancelToken, TransferCancelledError } from "./transfer-monitor";

/** Files transferred at the same time, over all connections. */
export const MAX_PARALLEL_TRANSFERS = 3;
/** And over one connection. */
export const MAX_PER_CONNECTION = 3;

/** The slot of a running transfer. */
export interface Slot {
  /** Let others use it while this transfer only waits. */
  release(): void;
  /** Wait for a slot again. */
  acquire(): Promise<void>;
  /** The slot was given some time ago: if the connection has to pause since, wait for a new one. */
  recheck(): Promise<void>;
}

/**
 * Slots for file transfers. One queue is shared by every connection. On a
 * connection that answers "slow down" nothing starts until the time it named;
 * the others go on. If that is too long to wait for, its transfers fail at once
 * and stay in their queues.
 */
export class QueueManager {
  private running = new Map<string, number>();
  private throttledUntil = new Map<string, number>();
  private waiting: Array<{ connection: string; start: () => void; fail: (err: Error) => void }> = [];
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private total = MAX_PARALLEL_TRANSFERS, private perConnection = MAX_PER_CONNECTION) {}

  /** Run a transfer as soon as a slot is free. Waiting ends at once when cancelled. */
  async run<T>(connection: string, token: CancelToken, transfer: (slot: Slot) => Promise<T>): Promise<T> {
    let held = false;
    const slot: Slot = {
      release: () => {
        if (!held) return;
        held = false;
        this.running.set(connection, (this.running.get(connection) || 1) - 1);
        this.startWaiting();
      },
      acquire: async () => {
        if (held) return;
        await this.acquire(connection, token);
        held = true;
      },
      recheck: async () => {
        if (this.pauseLeft(connection) > 0) slot.release();
        await slot.acquire();
      },
    };
    await slot.acquire();
    try {
      return await transfer(slot);
    } finally {
      slot.release();
    }
  }

  /** The service asked for a pause (429, Retry-After). */
  throttle(connection: string, ms: number): void {
    this.throttledUntil.set(connection, Math.max(this.throttledUntil.get(connection) || 0, Date.now() + ms));
    this.startWaiting();
  }

  private pauseLeft(connection: string): number {
    return Math.max(0, (this.throttledUntil.get(connection) || 0) - Date.now());
  }

  private get active(): number {
    let sum = 0;
    for (const count of this.running.values()) sum += count;
    return sum;
  }

  private hasSlot(connection: string): boolean {
    const mine = this.running.get(connection) || 0;
    return this.active < this.total && mine < this.perConnection && this.pauseLeft(connection) === 0;
  }

  private acquire(connection: string, token: CancelToken): Promise<void> {
    token.throwIfCancelled();
    return new Promise((resolve, reject) => {
      let unregister = () => {};
      const entry = {
        connection,
        start: () => {
          unregister();
          this.running.set(connection, (this.running.get(connection) || 0) + 1);
          resolve();
        },
        fail: (err: Error) => {
          unregister();
          reject(err);
        },
      };
      this.waiting.push(entry);
      unregister = token.onCancel(() => {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new TransferCancelledError());
      });
      this.startWaiting();
    });
  }

  private startWaiting(): void {
    for (let i = 0; i < this.waiting.length;) {
      const { connection } = this.waiting[i];
      const left = this.pauseLeft(connection);
      if (left > MAX_WAIT_IN_RUN_MS) {
        this.waiting.splice(i, 1)[0].fail(
          new RateLimitError(`The service asked to wait ${Math.ceil(left / 60000)} more minutes`, left));
      } else if (this.hasSlot(connection)) this.waiting.splice(i, 1)[0].start();
      else i++;
    }
    // Nobody will finish later to wake the throttled ones up.
    if (this.wakeTimer !== null) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    const ends = this.waiting.map(w => this.throttledUntil.get(w.connection) || 0).filter(t => t > Date.now());
    if (ends.length) this.wakeTimer = setTimeout(() => this.startWaiting(), Math.min(...ends) - Date.now() + 5);
  }

  stop(): void {
    if (this.wakeTimer !== null) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
  }
}

export const transferSlots = new QueueManager();
