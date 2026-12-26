import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Node has these, the sandbox Zotero runs add-ons in does not (checked in 7.0.32,
 * 9.0.6, 10.0.11 and 11.0). Code using them passes the tests and fails in Zotero.
 */
const MISSING = /(?<![\w.])(structuredClone|queueMicrotask)\s*\(|\bnew\s+(AbortController|FormData|ReadableStream)\b|(?<![\w.])console\.\w+\(/;

const root = join(__dirname, "../../src");
const files = (readdirSync(root, { recursive: true }) as string[]).filter(file => file.endsWith(".ts"));

describe("only globals the plugin sandbox has", () => {
  it.each(files)("%s", (file) => {
    expect(readFileSync(join(root, file), "utf8")).not.toMatch(MISSING);
  });
});
