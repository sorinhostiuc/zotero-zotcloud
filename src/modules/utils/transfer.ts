import { CancelToken, TransferCancelledError } from "../core/transfer-monitor";
import { ConflictError, NotFoundError, PermanentError, QuotaError, RateLimitError } from "./errors";

export interface TransferOptions {
  token?: CancelToken;
  onProgress?: (loaded: number, total: number) => void;
  /**
   * To be awaited right before the request by whoever prepares the data first
   * (encryption): the service may have asked for a pause meanwhile.
   */
  ready?: () => Promise<void>;
}

/** The user has to sign in again. Never retried and never opens a browser by itself. */
export class AuthRequiredError extends Error {
  constructor(providerName: string) {
    super(`${providerName}: sign-in required. Reconnect it in ZotCloud Settings.`);
    this.name = "AuthRequiredError";
  }
}

/** No data for this long means the connection is dead; a slow transfer is fine. */
export const STALL_TIMEOUT_MS = 60000;

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isAuthError(err: unknown): boolean {
  return err instanceof AuthRequiredError ||
    /authentication failed|failed: 401\b|error 401\b/i.test(errorMessage(err));
}

/** True only when the service definitely said that the path does not exist. */
export function isNotFoundError(err: unknown): boolean {
  // The message check is for errors that were stored as text (lastError).
  return err instanceof NotFoundError || /^File not found: /.test(errorMessage(err));
}

/** Settle with `promise`, or reject early on cancellation or a stalled connection. */
export function guard<T>(promise: Promise<T>, token?: CancelToken, onAbort?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let unregister = () => {};
    const timer = setTimeout(
      () => abort(new Error(`No data received for ${STALL_TIMEOUT_MS / 1000}s`)),
      STALL_TIMEOUT_MS,
    );
    const cleanup = () => {
      clearTimeout(timer);
      unregister();
    };
    const abort = (err: Error) => {
      cleanup();
      try { onAbort?.(); } catch { /* already closed */ }
      reject(err);
    };
    promise.then(
      value => { cleanup(); resolve(value); },
      err => { cleanup(); reject(err); },
    );
    if (token) unregister = token.onCancel(() => abort(new TransferCancelledError()));
  });
}

/** Read a fetch() body with progress, cancellation and stall detection. */
export async function readBody(response: Response, options: TransferOptions = {}): Promise<ArrayBuffer> {
  if (!response.body) return guard(response.arrayBuffer(), options.token);
  const reader = response.body.getReader();
  const total = Number(response.headers.get("Content-Length")) || 0;
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await guard(reader.read(), options.token, () => {
      reader.cancel().catch(() => {});
    });
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    options.onProgress?.(loaded, total);
  }
  const result = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result.buffer as ArrayBuffer;
}

/** Copy a blob to a file in pieces. */
export async function writeBlob(blob: Blob, path: string): Promise<void> {
  const CHUNK = 8 * 1024 * 1024;
  for (let offset = 0; offset === 0 || offset < blob.size; offset += CHUNK) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
    await IOUtils.write(path, bytes, { mode: offset === 0 ? "overwrite" : "append" });
  }
}

/** Wait that ends immediately, with an error, when cancelled. */
export function cancellableDelay(ms: number, token: CancelToken): Promise<void> {
  return new Promise((resolve, reject) => {
    let unregister = () => {};
    const timer = setTimeout(() => { unregister(); resolve(); }, ms);
    unregister = token.onCancel(() => {
      clearTimeout(timer);
      reject(new TransferCancelledError());
    });
  });
}

/** Settle with `promise`, or end at once when cancelled. For requests without a time limit of their own. */
export function cancellable<T>(promise: Promise<T>, token: CancelToken): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let unregister = () => {};
    promise.then(
      value => { unregister(); resolve(value); },
      err => { unregister(); reject(token.cancelled ? new TransferCancelledError() : err); },
    );
    unregister = token.onCancel(() => reject(new TransferCancelledError()));
  });
}

/** No room, or no permission, in the folder where a file has to be written. */
export class LocalDiskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalDiskError";
  }
}

export type FailureKind =
  /** The user has to sign in: stop the run. */
  | "auth"
  /** Every other file would fail in the same way: stop the run, try again later. */
  | "blocked"
  /** Repeating it cannot help: wait for the user or for a new version of the file. */
  | "permanent"
  | "temporary";

export function classifyFailure(err: unknown): FailureKind {
  if (isAuthError(err)) return "auth";
  if (err instanceof QuotaError || err instanceof LocalDiskError || /failed: 507\b/.test(errorMessage(err))) {
    return "blocked";
  }
  if (err instanceof PermanentError || /failed: (400|403|405|413|415)\b/.test(errorMessage(err))) return "permanent";
  return "temporary";
}

/** How long the service asked us to wait, 0 if it did not say. */
export function retryAfter(err: unknown): number {
  return err instanceof RateLimitError ? err.retryAfterMs : 0;
}

const RETRY_DELAYS_MS = [1000, 3000];
/** A longer Retry-After is left to the queue, which survives a restart. */
export const MAX_WAIT_IN_RUN_MS = 60000;

/** Retry temporary failures; cancellation, sign-in, missing files and definite refusals fail at once. */
export async function withRetry<T>(
  operation: () => Promise<T>,
  token: CancelToken,
  onRetry?: (attempt: number, err: unknown) => void,
  pause: (ms: number, err: unknown) => Promise<void> = ms => cancellableDelay(ms, token),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    token.throwIfCancelled();
    try {
      return await operation();
    } catch (err) {
      if (token.cancelled) throw new TransferCancelledError();
      const wait = Math.max(RETRY_DELAYS_MS[attempt] * (0.8 + 0.4 * Math.random()), retryAfter(err));
      if (
        attempt >= RETRY_DELAYS_MS.length || wait > MAX_WAIT_IN_RUN_MS || classifyFailure(err) !== "temporary" ||
        isNotFoundError(err) || err instanceof ConflictError || err instanceof TransferCancelledError
      ) throw err;
      onRetry?.(attempt + 1, err);
      await pause(wait, err);
    }
  }
}

/** One item's place among those that runPool() works on. */
export interface PoolPlace {
  /** Wait without keeping others out: the next item starts meanwhile. */
  pause(wait: () => Promise<void>): Promise<void>;
}

/** So many items may wait beside the running ones; more would only pile up behind a server that is down. */
const MAX_PAUSED = 10;

/**
 * Run `worker` over `items` with at most `limit` in flight, not counting those
 * in PoolPlace.pause(). Stops early when it returns false. After a pause an
 * item goes on at once, so what must not exceed the limit then needs a slot of
 * its own (see QueueManager).
 */
export async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T, place: PoolPlace) => Promise<boolean>,
): Promise<void> {
  let next = 0;
  let stopped = false;
  let running = 0;
  let paused = 0;
  await new Promise<void>((resolve, reject) => {
    const place: PoolPlace = {
      async pause(wait) {
        if (paused >= MAX_PAUSED) return wait();
        paused++;
        running--;
        startMore();
        try {
          await wait();
        } finally {
          paused--;
          running++;
        }
      },
    };
    const work = async (item: T) => {
      try {
        if (!await worker(item, place)) stopped = true;
      } catch (err) {
        stopped = true;
        reject(err);
      }
      running--;
      startMore();
    };
    const startMore = () => {
      while (!stopped && running < limit && next < items.length) {
        running++;
        void work(items[next++]);
      }
      if (running === 0 && paused === 0) resolve();
    };
    startMore();
  });
}
