/**
 * Errors, notices and summaries are written in English and translated where
 * they are shown. A new message without a Romanian text fails here.
 */
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MESSAGES } from "../../src/modules/utils/messages-list";

const read = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8");
const values = (locale: string) => new Map(read(`addon/locale/${locale}/zotcloud-messages.ftl`)
  .split("\n").filter(line => line.startsWith("zotcloud-msg-"))
  .map(line => [line.slice(0, line.indexOf(" = ")), line.slice(line.indexOf(" = ") + 3)]));

class Romanian {
  formatValueSync(id: string, args: Record<string, string>) {
    const value = values("ro-RO").get(id);
    return value?.replace(/\{ "( +)" \}/g, "$1").replace(/\{ \$(\w+) \}/g, (_, name) => args[name]) ?? null;
  }
}

let localize: (text: string) => string;
let former: unknown;
beforeAll(async () => {
  former = (globalThis as any).Localization;
  (globalThis as any).Localization = Romanian;
  vi.resetModules();
  ({ localize } = await import("../../src/modules/utils/localize"));
});
afterAll(() => { (globalThis as any).Localization = former; });

/** Every literal message given to an Error, a notice or the journal, with "7" for each value. */
function thrown(): string[] {
  const found: string[] = [];
  const text = (node: ts.Node): string | null => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(s => "7" + s.literal.text).join("");
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const a = text(node.left), b = text(node.right);
      return a === null && b === null ? null : (a ?? "7") + (b ?? "7");
    }
    return null;
  };
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(__dirname, "../..", dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { walk(path); continue; }
      const visit = (node: ts.Node) => {
        const call = ts.isNewExpression(node) && /Error$/.test(node.expression.getText()) ||
          ts.isCallExpression(node) && /transferMonitor\.(record|notice)$/.test(node.expression.getText());
        if (call) {
          for (const argument of (node as ts.CallExpression).arguments ?? []) {
            const value = text(argument);
            // Words of its own, not only an identifier or a value with punctuation.
            if (value && /[a-z]{2,} [a-z]{2,}/i.test(value)) found.push(value);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true));
    }
  };
  walk("src");
  return found;
}

describe("Romanian messages", () => {
  it("has the same list in both locales, as the code writes it", () => {
    const ids = MESSAGES.map(([id]) => `zotcloud-msg-${id}`);
    expect([...values("en-US").keys()]).toEqual(ids);
    expect([...values("ro-RO").keys()]).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("translates every error and notice in the source", () => {
    const all = thrown();
    expect(all.length).toBeGreaterThan(100);
    // Programming mistakes that no user action can reach.
    const internal = /^(Unknown provider type|Missing migration|This provider is behind|Google Drive$)/;
    expect(all.filter(message => !internal.test(message) && localize(message) === message)).toEqual([]);
  });

  it("translates composed messages and keeps names, paths and unknown text", () => {
    expect(localize("Failed: WebDAV URL not configured")).toBe("Eșec: Adresa WebDAV nu este configurată");
    expect(localize("webdav: Dropbox is full: /a b.pdf | gdrive: Google Drive is full"))
      .toBe("webdav: Dropbox este plin: /a b.pdf | gdrive: Google Drive este plin");
    expect(localize("Pulled webdav: 3 entries")).toContain("3 intrări");
    expect(localize("something nobody wrote")).toBe("something nobody wrote");
    expect(localize("WebDAV Configuration")).toBe("Configurare WebDAV");
  });
});
