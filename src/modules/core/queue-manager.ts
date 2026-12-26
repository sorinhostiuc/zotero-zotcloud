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
}

/**
 * Slots for file transfers. One queue is shared by every connection. A
 * connection that answers "slow down" gets a single slot and a pause.
 */
export class QueueManager {
  private running = new Map<string, number>();
  private throttledUntil = new Map<string, number>();
  private waiting: Array<{ connection: string; start: () => void }> = [];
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
  }

  private get active(): number {
    let sum = 0;
    for (const count of this.running.values()) sum += count;
    return sum;
  }

  private hasSlot(connection: string): boolean {
    const mine = this.running.get(connection) || 0;
    if (this.active >= this.total || mine >= this.perConnection) return false;
    return mine === 0 || (this.throttledUntil.get(connection) || 0) <= Date.now();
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
      if (this.hasSlot(this.waiting[i].connection)) this.waiting.splice(i, 1)[0].start();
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
