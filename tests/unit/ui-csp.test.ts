import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const content = join(__dirname, "../../addon/chrome/content");

describe("add-on pages under Zotero's content policy", () => {
  // With security.chrome_baseline_csp.enabled, Zotero 11.0 blocks inline script.
  it.each(readdirSync(content).filter(name => /\.x?html$/.test(name)))("%s has no inline script or handler", (name) => {
    const page = readFileSync(join(content, name), "utf8");
    expect(page).not.toMatch(/<(html:)?script(?![^>]*\ssrc=)[^>]*>/i);
    expect(page).not.toMatch(/<[^>]+\son[a-z]+\s*=/i);
  });
});
