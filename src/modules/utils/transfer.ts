import { CancelToken, TransferCancelledError } from "../core/transfer-monitor";
import { NotFoundError } from "./errors";

export interface TransferOptions {
  token?: CancelToken;
  onProgress?: (loaded: number, total: number) => void;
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

const RETRY_DELAYS_MS = [1000, 3000];

/** Retry temporary failures; cancellation, sign-in and missing files fail at once. */
export async function withRetry<T>(
  operation: () => Promise<T>,
  token: CancelToken,
  onRetry?: (attempt: number, err: unknown) => void,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    token.throwIfCancelled();
    try {
      return await operation();
    } catch (err) {
      if (token.cancelled) throw new TransferCancelledError();
      if (attempt >= RETRY_DELAYS_MS.length || isAuthError(err) || isNotFoundError(err)) throw err;
      onRetry?.(attempt + 1, err);
      await cancellableDelay(RETRY_DELAYS_MS[attempt], token);
    }
  }
}

/** Run `worker` over `items` with at most `limit` in flight. Stops early when it returns false. */
export async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<boolean>,
): Promise<void> {
  let next = 0;
  let stopped = false;
  const run = async () => {
    while (!stopped && next < items.length) {
      if (!await worker(items[next++])) stopped = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}
