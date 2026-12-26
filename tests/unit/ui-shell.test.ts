import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain script
import { deterministicZip } from "../../scripts/deterministic-zip.mjs";
import { initToolbar } from "../../src/modules/ui/toolbar";
import { localizeForm, tr } from "../../src/modules/utils/l10n";
import { log, logError } from "../../src/modules/utils/logger";
import { TransferCancelledError } from "../../src/modules/core/transfer-monitor";

const root = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("toolbar (E-10, E-19)", () => {
  it("badges every items toolbar, also one built later, and removes only its own", () => {
    vi.useFakeTimers();
    (globalThis as any).Zotero.ZotCloud = {
      stateManager: { getSyncState: () => ({ status: "idle", provider: "webdav", lastSuccessfulSync: 0 }) },
      syncEngine: { getConnections: () => [] },
    };
    const make = () => {
      const doc = document.implementation.createHTMLDocument();
      doc.body.innerHTML = '<div id="zotero-items-toolbar" class="zotero-items-toolbar"></div>';
      return { document: doc, innerWidth: 1600 } as any;
    };
    const first = make();
    const second = make();
    const removeFirst = initToolbar(first);
    const removeSecond = initToolbar(second);
    first.document.body.insertAdjacentHTML("beforeend", '<div class="zotero-items-toolbar"></div>');
    vi.advanceTimersByTime(1100);
    expect(first.document.querySelectorAll("#zotcloud-sync-badge")).toHaveLength(2);
    expect(first.document.getElementById("zotcloud-status-text").textContent).toBe("ZotCloud not connected");
    removeSecond();
    expect(second.document.querySelectorAll('[id^="zotcloud-"]')).toHaveLength(0);
    expect(first.document.querySelectorAll("#zotcloud-sync-badge")).toHaveLength(2);
    removeFirst();
    vi.useRealTimers();
  });
});

describe("strings (E-22)", () => {
  const messages = (locale: string) => new Map(
    read(`addon/locale/${locale}/zotcloud.ftl`).split(/\n(?=\S)/)
      .filter(block => block.startsWith("zotcloud-"))
      .map(block => [block.split(" = ")[0], [...new Set(block.match(/\$\w+/g))].sort().join()]));

  it("Romanian has every message and placeholder, with diacritics", () => {
    expect(messages("ro-RO")).toEqual(messages("en-US"));
    expect(read("addon/locale/ro-RO/zotcloud.ftl")).toMatch(/[ăâîșț]/);
  });

  it("translates the connection forms after they are built", () => {
    const form = document.createElement("div");
    form.innerHTML = "<button>Test Connection</button><div>My own data</div>";
    localizeForm(form);
    expect(form.textContent).toBe(tr("zotcloud-form-test") + "My own data");
  });
});

it("ordinary log lines do not reach the error console (F-17)", () => {
  const Z = (globalThis as any).Zotero;
  Z.log.mockClear();
  log("hello");
  expect(Z.log).not.toHaveBeenCalled();
  expect(Z.debug).toHaveBeenCalledWith("[ZotCloud] hello");
});

describe("packaging", () => {
  it("declares only tested Zotero versions (F-12)", () => {
    expect(JSON.parse(read("addon/manifest.json")).applications.zotero.strict_max_version).toBe("11.*");
  });

  it("never publishes a suffixed tag as the latest release, and type-checks in CI (F-11, F-14)", () => {
    const workflow = read(".github/workflows/release.yml");
    expect(workflow).toContain("--prerelease --latest=false");
    expect(workflow).toContain("npm run typecheck");
  });

  it("needs no git dependency, so npm 12 can install it", () => {
    expect(read("package-lock.json")).not.toMatch(/"resolved": "git/);
  });

  it("builds byte-identical archives whatever the file times", () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-zip-"));
    const input = join(dir, "in");
    execFileSync("mkdir", ["-p", join(input, "sub")]);
    writeFileSync(join(input, "b.txt"), "bbbb");
    writeFileSync(join(input, "sub/a.txt"), "aaaa".repeat(100));
    deterministicZip(input, join(dir, "1.zip"));
    utimesSync(join(input, "b.txt"), new Date(0), new Date(0));
    deterministicZip(input, join(dir, "2.zip"));
    expect(readFileSync(join(dir, "1.zip")).equals(readFileSync(join(dir, "2.zip")))).toBe(true);
    expect(execFileSync("unzip", ["-p", join(dir, "1.zip"), "sub/a.txt"]).toString()).toBe("aaaa".repeat(100));
  });
});

it("a cancelled request is not reported as an error (F-09)", () => {
  const Z = (globalThis as any).Zotero;
  Z.log.mockClear();
  logError("Attachment upload failed", new TransferCancelledError());
  expect(Z.log).not.toHaveBeenCalled();
});
