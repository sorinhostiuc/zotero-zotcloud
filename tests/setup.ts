import { vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A small stand-in for Fluent, reading the real en-US strings. */
class TestLocalization {
  private messages = new Map<string, string>();
  constructor() {
    const ftl = readFileSync(join(__dirname, "../addon/locale/en-US/zotcloud.ftl"), "utf8");
    for (const block of ftl.split(/\n(?=\S)/)) {
      const at = block.indexOf(" = ");
      if (at > 0 && !block.startsWith("#")) this.messages.set(block.slice(0, at), block.slice(at + 3).trim());
    }
  }
  formatValueSync(id: string, args: Record<string, unknown> = {}): string | null {
    let value = this.messages.get(id);
    if (value === undefined) return null;
    const variants = /^\{ \$count ->\s*\[one\] (.*)\s*\*\[other\] (.*)\s*\}$/.exec(value);
    if (variants) value = (args.count === 1 ? variants[1] : variants[2]).trim();
    return value.replace(/\{ \$(\w+) \}/g, (_, name) => String(args[name]));
  }
}
(globalThis as any).Localization = TestLocalization;

// Mock Zotero global for test environment
(globalThis as any).Zotero = {
  log: vi.fn(),
  debug: vi.fn(),
  Prefs: {
    get: vi.fn().mockReturnValue(""),
    set: vi.fn(),
  },
  Notifier: {
    registerObserver: vi.fn().mockReturnValue("mock-notifier-id"),
    unregisterObserver: vi.fn(),
  },
  Items: {
    get: vi.fn(),
    getByLibraryAndKey: vi.fn(),
  },
  Collections: {
    get: vi.fn(),
    getByLibraryAndKey: vi.fn(),
  },
  ItemTypes: {
    getName: vi.fn().mockReturnValue("journalArticle"),
    getID: vi.fn().mockReturnValue(1),
  },
  ItemFields: {
    getItemTypeFields: vi.fn().mockReturnValue([]),
    getName: vi.fn().mockReturnValue("title"),
  },
  CreatorTypes: {
    getName: vi.fn().mockReturnValue("author"),
    getID: vi.fn().mockReturnValue(1),
  },
  DB: {
    queryAsync: vi.fn().mockResolvedValue([]),
    executeTransaction: vi.fn().mockImplementation(async (fn: any) => fn()),
  },
  version: "7.0.0",
  initializationPromise: Promise.resolve(),
  unlockPromise: Promise.resolve(),
  uiReadyPromise: Promise.resolve(),
  getMainWindow: vi.fn().mockReturnValue({ openDialog: vi.fn() }),
  PreferencePanes: {
    register: vi.fn(),
  },
};

(globalThis as any).Components = {
  classes: {},
  interfaces: {},
};

(globalThis as any).Services = {
  io: { newURI: vi.fn() },
  scriptloader: { loadSubScript: vi.fn() },
  prefs: {
    getDefaultBranch: vi.fn().mockReturnValue({
      setCharPref: vi.fn(),
      setBoolPref: vi.fn(),
      setIntPref: vi.fn(),
    }),
  },
};

(globalThis as any).IOUtils = {
  read: vi.fn().mockResolvedValue(new Uint8Array()),
};
