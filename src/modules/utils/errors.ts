/**
 * Error classes shared by the providers and their callers (contract 1).
 * Anything that is not one of these means "unknown": never treat it as
 * "the file is not there".
 */
import { AuthRequiredError } from "./transfer";

export { AuthRequiredError };

/** The service definitely says the path does not exist. */
export class NotFoundError extends Error {
  constructor(path: string) {
    // isNotFoundError() also recognises this prefix in a stored message.
    super(`File not found: ${path}`);
    this.name = "NotFoundError";
  }
}

/**
 * The service asked us to slow down. retryAfterMs is 0 if it only is
 * unavailable for now (503) and did not name a time: that may concern one
 * request, so the usual short waits apply. The retry policy belongs to the caller.
 */
export class RateLimitError extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
    this.name = "RateLimitError";
  }
}

export class QuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaError";
  }
}

/** The file is not in the state the writer expected (version changed). */
export class ConflictError extends Error {
  constructor(path: string) {
    super(`Changed in the cloud since it was read: ${path}`);
    this.name = "ConflictError";
  }
}

/** Repeating the same request cannot succeed. */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

const DEFAULT_RETRY_AFTER_MS = 30000;

/** Retry-After as seconds or an HTTP date. */
export function parseRetryAfter(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === "") return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(String(value));
  return Number.isNaN(date) ? DEFAULT_RETRY_AFTER_MS : Math.max(0, date - Date.now());
}

/**
 * Turn a failed HTTP status into an error. 404 and 409 are left to the caller:
 * only it knows whether they are definite.
 */
export function httpError(
  service: string,
  what: string,
  status: number,
  detail = "",
  retryAfter?: string | null,
): Error {
  const message = `${service} ${what} failed: ${status} ${detail}`.trim();
  if (status === 401) return new AuthRequiredError(service);
  if (status === 429 || status === 503) {
    return new RateLimitError(message, status === 503 && !retryAfter ? 0 : parseRetryAfter(retryAfter));
  }
  if (status === 507) return new QuotaError(message);
  if ([400, 403, 405, 410, 413, 415].includes(status)) return new PermanentError(message);
  return new Error(message);
}
