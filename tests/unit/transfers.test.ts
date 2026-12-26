import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CancelToken, TransferCancelledError, TransferMonitor } from "../../src/modules/core/transfer-monitor";
import {
  AuthRequiredError, STALL_TIMEOUT_MS, guard, isAuthError, runPool, withRetry,
} from "../../src/modules/utils/transfer";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("TransferMonitor", () => {
  it("collapses a repeated notice into one with a counter", () => {
    const monitor = new TransferMonitor();
    for (let i = 0; i < 5; i++) monitor.notice("sync:webdav", "401");
    expect(monitor.getState().notices).toEqual([{ text: "401", count: 5 }]);
    expect(monitor.getState().journal).toHaveLength(1);
  });

  it("clears a failure when the same file succeeds later", () => {
    const monitor = new TransferMonitor();
    monitor.finishFile(monitor.startFile("a.pdf"), "k", "500");
    expect(monitor.getState().failures).toHaveLength(1);
    monitor.finishFile(monitor.startFile("a.pdf"), "k");
    expect(monitor.getState().failures).toHaveLength(0);
  });

  it("pauses on cancel and gets a fresh token on resume", () => {
    const monitor = new TransferMonitor();
    const token = monitor.token;
    monitor.cancel();
    expect(token.cancelled).toBe(true);
    expect(monitor.paused).toBe(true);
    monitor.resume();
    expect(monitor.paused).toBe(false);
    expect(monitor.token.cancelled).toBe(false);
  });

  it("coalesces updates for subscribers", () => {
    const monitor = new TransferMonitor();
    const listener = vi.fn();
    monitor.subscribe(listener);
    for (let i = 0; i < 200; i++) monitor.finishFile(monitor.startFile(`${i}`), `${i}`);
    vi.advanceTimersByTime(300);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("transfer helpers", () => {
  it("retries temporary failures", async () => {
    const operation = vi.fn()
      .mockRejectedValueOnce(new Error("failed: 503"))
      .mockResolvedValueOnce("ok");
    const result = withRetry(operation, new CancelToken());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("does not retry sign-in errors", async () => {
    const operation = vi.fn().mockRejectedValue(new AuthRequiredError("Dropbox"));
    await expect(withRetry(operation, new CancelToken())).rejects.toThrow("sign-in required");
    expect(operation).toHaveBeenCalledTimes(1);
    expect(isAuthError(new Error("WebDAV GET /x failed: 401 Unauthorized"))).toBe(true);
  });

  it("cancels during the retry wait", async () => {
    const token = new CancelToken();
    const result = withRetry(() => Promise.reject(new Error("failed: 503")), token);
    const expectation = expect(result).rejects.toBeInstanceOf(TransferCancelledError);
    await vi.advanceTimersByTimeAsync(100);
    token.cancel();
    await expectation;
  });

  it("aborts a stalled transfer", async () => {
    const abort = vi.fn();
    const expectation = expect(guard(new Promise(() => {}), undefined, abort)).rejects.toThrow("No data");
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS);
    await expectation;
    expect(abort).toHaveBeenCalled();
  });

  it("respects the concurrency limit and stops early", async () => {
    vi.useRealTimers();
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await runPool(Array.from({ length: 30 }, (_, i) => i), 3, async (i) => {
      peak = Math.max(peak, ++running);
      await new Promise(resolve => setTimeout(resolve, 1));
      running--;
      seen.push(i);
      return i < 10;
    });
    expect(peak).toBe(3);
    expect(seen.length).toBeLessThan(15);
  });
});
