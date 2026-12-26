import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadRequest } from "../../src/modules/providers/provider";
import { CancelToken, TransferCancelledError } from "../../src/modules/core/transfer-monitor";
import { STALL_TIMEOUT_MS } from "../../src/modules/utils/transfer";

let xhr: any;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("XMLHttpRequest", class {
    status = 0;
    responseText = "";
    upload: any = {};
    aborted = false;
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    send() { xhr = this; }
    abort() { this.aborted = true; this.onabort?.(); }
    onabort?: () => void;
    onload?: () => void;
    onerror?: () => void;
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const start = () => uploadRequest("https://x.test/a", { method: "POST", headers: {}, body: new Uint8Array(3) });
const answer = (status: number, text: string) => { xhr.status = status; xhr.responseText = text; xhr.onload(); };

describe("uploadRequest (G-05)", () => {
  it("aborts the request before reporting a stall, so a retry cannot overlap it", async () => {
    let abortedWhenReported: boolean | undefined;
    const result = start().catch((err) => { abortedWhenReported = xhr.aborted; throw err; });
    const expectation = expect(result).rejects.toThrow("stalled");
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS);
    await expectation;
    expect(abortedWhenReported).toBe(true);
  });

  it("lets a slow but moving upload finish, however long it takes", async () => {
    const result = start();
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS / 2);
      xhr.upload.onprogress();
    }
    // Everything sent: the server may need long to answer.
    xhr.upload.onload();
    await vi.advanceTimersByTimeAsync(STALL_TIMEOUT_MS * 3);
    answer(200, '{"a":1}');
    await expect((await result).json()).resolves.toEqual({ a: 1 });
    expect(xhr.aborted).toBe(false);
  });

  it("Cancel aborts the running request at once, and progress is reported", async () => {
    const token = new CancelToken();
    const seen: number[] = [];
    const result = uploadRequest("https://x.test/a", { method: "POST", headers: {}, body: new Uint8Array(3) },
      { token, onProgress: loaded => seen.push(loaded) });
    const expectation = expect(result).rejects.toBeInstanceOf(TransferCancelledError);
    xhr.upload.onprogress({ loaded: 2, total: 3, lengthComputable: true });
    token.cancel();
    await expectation;
    expect(seen).toEqual([2]);
    expect(xhr.aborted).toBe(true);
  });

  it("gives up on a server that never answers", async () => {
    const expectation = expect(start()).rejects.toThrow("stalled");
    xhr.upload.onload();
    await vi.advanceTimersByTimeAsync(5 * 60000);
    await expectation;
    expect(xhr.aborted).toBe(true);
  });

  it("passes on statuses and network errors", async () => {
    const limited = start();
    answer(308, "");
    expect((await limited).status).toBe(308);
    const failed = expect(start()).rejects.toThrow("Network error");
    xhr.onerror();
    await failed;
  });
});
