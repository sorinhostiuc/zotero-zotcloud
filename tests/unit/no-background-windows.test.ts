import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * On tiling compositors every new window takes the keyboard focus, so sync code
 * must not open one. Only these files may, each in response to a user click.
 */
const ALLOWED: Record<string, string> = {
  "hooks.ts": "menu commands: settings and cloud browser",
  "modules/ui/progress-window.ts": "menu item / toolbar button",
  "modules/ui/conflicts-window.ts": "menu item / toolbar count",
  "modules/ui/preferences.ts": "settings pane",
  "modules/providers/oauth-helper.ts": "sign-in, reached only with { interactive: true }",
};
const OPENS_WINDOW =
  /ProgressWindow\(\{|\.openDialog\(|\.openWindow\(|\bwin(dow)?\.open\(|launchURL\(|\.focus\(|getAttention\(|Services\.prompt|\balert\(|\bconfirm\(/;

const root = join(__dirname, "../../src");
const files = (readdirSync(root, { recursive: true }) as string[]).filter(file => file.endsWith(".ts"));

describe("background work opens no windows", () => {
  it.each(files.filter(file => !(file in ALLOWED)))("%s", (file) => {
    expect(readFileSync(join(root, file), "utf8")).not.toMatch(OPENS_WINDOW);
  });

  it("nothing uses Zotero's popup progress window", () => {
    const users = files.filter(file => /ProgressWindow\(\{/.test(readFileSync(join(root, file), "utf8")));
    expect(users).toEqual([]);
  });

  it("only menu commands and the toolbar open the conflicts window", () => {
    const users = files.filter(file => /openConflictsWindow\b/.test(readFileSync(join(root, file), "utf8")));
    expect(users.sort()).toEqual(["hooks.ts", "modules/ui/conflicts-window.ts", "modules/ui/toolbar.ts"]);
  });

  it("only the settings pane signs in interactively", () => {
    const users = files.filter(file => /interactive:\s*true/.test(readFileSync(join(root, file), "utf8")));
    expect(users).toEqual(["modules/ui/preferences.ts"]);
  });

  // It opens the primary password dialog.
  it("only menu commands and the settings pane unlock the password store", () => {
    const users = files.filter(file => /unlockStore\(/.test(readFileSync(join(root, file), "utf8")));
    expect(users.sort()).toEqual([
      "hooks.ts", "modules/core/credentials.ts", "modules/ui/encryption-settings.ts", "modules/ui/preferences.ts",
    ]);
  });
});
