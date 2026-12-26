import { beforeEach, describe, expect, it, vi } from "vitest";
import { DropboxProvider } from "../../src/modules/providers/dropbox";
import { fakeDropbox, str } from "./fake-cloud";

let dbx: ReturnType<typeof fakeDropbox>;
let provider: DropboxProvider;

beforeEach(() => {
  dbx = fakeDropbox();
  vi.stubGlobal("fetch", dbx.fetch);
  provider = new DropboxProvider();
  (provider as any).token = { accessToken: "t", expiresAt: Date.now() + 3600e3 };
});

describe("Dropbox", () => {
  it("D-02: lists every page", async () => {
    for (let i = 0; i < 7; i++) dbx.put(`/Z/c/${i}.json`, new Uint8Array(1));
    dbx.state.pageSize = 2;
    expect(await provider.list("/Z/c")).toHaveLength(7);
  });
});
