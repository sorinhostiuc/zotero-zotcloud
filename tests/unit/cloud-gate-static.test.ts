import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Nothing may reach a cloud folder except through CloudGate. Outside the
 * providers and the gate, a provider that has just been created may only sign
 * in and be handed over; requests of any other kind do not exist.
 */
const root = join(__dirname, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const list = (dir: string, pattern: RegExp) =>
  (readdirSync(join(root, dir), { recursive: true }) as string[]).filter(f => pattern.test(f)).map(f => `${dir}/${f}`);
const sources = list("src", /\.ts$/);

/** The code that is trusted with a provider: itself, the gate, and the steps before a gate exists. */
const TRUSTED = /^src\/modules\/(providers\/|crypto\/folder\.ts$)/;
const SIGN_IN = new Set(["authenticate", "configure", "persist", "getUrl", "getName", "setCredentials"]);
const HANDED_TO = new Set(["addProvider", "gated", "signIn", "prepare"]);
const PROVIDER_TYPE = /\b(CloudProvider|WireProvider|(WebDAV|GoogleDrive|Dropbox|PCloud)Provider)\b/;
/** Constructor and function parameters that receive what addProvider() has already gated. */
const RECEIVES_GATE = new Set([
  "src/modules/core/attachment-sync.ts", "src/modules/core/attachment-manifest.ts", "src/modules/core/cloud-plan.ts",
  "src/modules/core/cloud-log.ts", "src/modules/core/mark-ages.ts", "src/modules/core/file-sync.ts",
]);

/** Uses of an ungated provider that are neither signing in nor handing over. */
export function misuses(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.ES2022, true);
  const found: string[] = [];
  const creates = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (ts.isNewExpression(node)) return /^(WebDAV|GoogleDrive|Dropbox|PCloud)Provider$/.test(node.expression.getText());
    if (ts.isCallExpression(node)) return node.expression.getText() === "createProvider";
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return creates(node.expression);
    return false;
  };
  const check = (name: string, scope: ts.Node, declaration: ts.Node) => {
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === name && node.parent !== declaration &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
        !ts.isPropertySignature(node.parent) && !ts.isPropertyAssignment(node.parent)) {
        const parent = node.parent;
        const signsIn = ts.isPropertyAccessExpression(parent) && SIGN_IN.has(parent.name.text);
        const handsOver = ts.isCallExpression(parent) && parent.arguments.includes(node as any) &&
          HANDED_TO.has(parent.expression.getText().split(".").pop()!);
        if (!signsIn && !handsOver) found.push(`${file}: ${parent.getText().slice(0, 80)}`);
      } else if (ts.isPropertyAssignment(node.parent ?? node) && ts.isIdentifier(node) && node.text === name &&
        (node.parent as ts.PropertyAssignment).initializer === node) {
        found.push(`${file}: ${node.parent.getText()}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
  };
  const walk = (node: ts.Node): void => {
    if (creates(node)) {
      let up = node.parent;
      while (ts.isAwaitExpression(up) || ts.isParenthesizedExpression(up) || ts.isAsExpression(up)) up = up.parent;
      const handed = ts.isCallExpression(up) && HANDED_TO.has(up.expression.getText().split(".").pop()!);
      if (!handed && !(ts.isVariableDeclaration(up) && ts.isIdentifier(up.name))) found.push(`${file}: ${up.getText().slice(0, 80)}`);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && creates(node.initializer)) {
      let scope: ts.Node = node;
      while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
      check(node.name.text, scope, node);
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && PROVIDER_TYPE.test(node.type?.getText() || "") &&
      !RECEIVES_GATE.has(file) && (node.parent as ts.FunctionLikeDeclaration).body) {
      check(node.name.text, (node.parent as ts.FunctionLikeDeclaration).body!, node);
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
}

/** Whatever the contract of the providers has, now or later, the gate must have too: optional parts would be lost silently. */
function checkContract(aboutPaths: string[], gate: ts.SourceFile): void {
  const members = (source: ts.SourceFile, name: string): ts.Node[] => {
    let found: ts.Node[] = [];
    ts.forEachChild(source, (node) => {
      if ((ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name) found = [...node.members];
    });
    return found;
  };
  const nameOf = (node: any): string => node.name?.getText() || "";
  const here = new Set(members(gate, "CloudGate").map(nameOf));
  const contract = members(
    ts.createSourceFile("p.ts", read("src/modules/providers/provider.ts"), ts.ScriptTarget.ES2022, true), "CloudProvider");
  expect(contract.length).toBeGreaterThan(15);
  expect(contract.map(nameOf).filter(name => !here.has(name))).toEqual([]);
  const takesPath = contract.filter((m: any) => m.parameters?.some((p: any) => /path/i.test(p.name.getText()))).map(nameOf);
  expect(takesPath.filter(name => !aboutPaths.includes(name))).toEqual([]);
}

describe("no way around the gate", () => {
  it("an ungated provider only signs in or is handed over", () => {
    expect(sources.filter(f => !TRUSTED.test(f)).flatMap(f => misuses(f, read(f)))).toEqual([]);
  });
  it.each([
    ["direct upload", `const p = createProvider(t); await p.upload("/x", "y");`],
    ["upload without a variable", `await createProvider(t).upload("/x", "y");`],
    ["handed to somebody else", `const p = new WebDAVProvider("webdav"); new AttachmentSync(p, s, f);`],
    ["another name", `const p = createProvider(t); const q = p; q.upload("/x", "y");`],
    ["a method taken out", `const p = createProvider(t); const { upload } = p;`],
    ["put into an object", `const p = createProvider(t); conn = { provider: p };`],
    ["a parameter", `function f(p: CloudProvider) { return p.download("/x"); }`],
  ])("the check notices: %s", (_, code) => {
    expect(misuses("src/hooks.ts", `async function g() { ${code} }`)).not.toEqual([]);
  });

  it("only providers talk to the network", () => {
    const network = /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon|Zotero\.HTTP|nsIHttpChannel|NetUtil/;
    const offenders = [...sources.filter(f => !/^src\/modules\/providers\//.test(f)), ...list("addon", /\.(html|xhtml|js)$/)]
      .filter((f) => {
        const code = read(f).replace(/^\s*(\/\/|\/?\*).*$/gm, "");
        // A function of its own may be called fetch.
        return network.test(/const fetch = (async )?\(/.test(code) ? code.replace(/\bfetch\(/g, "own(") : code);
      });
    expect(offenders).toEqual([]);
  });

  it("every connection of the engine is made of a gate", () => {
    const engine = read("src/modules/core/sync-engine.ts");
    const body = engine.slice(engine.indexOf("  addProvider("), engine.indexOf("  removeProvider("));
    const parameter = body.match(/addProvider\(key: string, (\w+): CloudProvider/)![1];
    expect(body.match(new RegExp(`\\b${parameter}\\b`, "g"))).toHaveLength(2);
    expect(body).toContain(`const provider = gated(${parameter}, key, folder);`);
    expect(engine).toMatch(/interface ProviderConnection \{[^}]*provider: CloudGate;/);
    expect(engine.match(/new AttachmentSync\(/g)).toHaveLength(1);
    expect(engine.match(/this\.connections\.push\(/g)).toHaveLength(1);
  });

  it("the interface reaches a cloud folder only through the engine's connections", () => {
    // Files of the interface that know providers at all. A new one has to be looked at first.
    const knows = sources.filter(f => /^src\/modules\/ui\//.test(f)).filter(f => /providers\/|\bcreateProvider\b/.test(read(f)));
    expect(knows.sort()).toEqual(["browser-connection", "encryption-settings", "preferences"].map(n => `src/modules/ui/${n}.ts`));
    const scripts = list("addon", /\.(html|xhtml|js)$/);
    expect(scripts).toContain("addon/chrome/content/browser-main.js");
    expect(scripts).toContain("addon/chrome/content/conflicts-window.js");
    for (const file of scripts) {
      const code = read(file).replace(/^\s*\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/createProvider|new \w*Provider\(|\.sealWith\b/);
      // Whatever holds a provider there got it from a connection, or from the gate made for the form.
      for (const [, value] of code.matchAll(/\b\w*[pP]rovider = ([^\n]+)/g)) {
        expect(value, file).toMatch(/^(null;|conn\.provider;|await Zotero\.ZotCloud\.openWebDAVFolder\(\{)/);
      }
    }
  });

  it("the gate does not hand its provider out", () => {
    const gate = read("src/modules/providers/cloud-gate.ts");
    expect(gate).not.toMatch(/return this\.#inner;|=> this\.#inner[;,)]/);
    const sealers = sources.filter(f => /\.sealWith\b/.test(read(f)));
    expect(sealers.filter(f => f !== "src/modules/utils/lifecycle.ts")).toEqual([]);
    // Each public method that carries data decides about encryption first.
    const source = ts.createSourceFile("gate.ts", gate, ts.ScriptTarget.ES2022, true);
    const carriers = ["upload", "download", "readVersioned", "writeVersioned", "delete", "list", "mkdir", "move", "copy", "getFileInfo", "exists", "serverTime"];
    const seen: string[] = [];
    ts.forEachChild(source, function visit(node) {
      if (ts.isMethodDeclaration(node) && carriers.includes(node.name.getText())) {
        seen.push(node.name.getText());
        expect(node.body!.statements[0].getText()).toMatch(/^if \(!this\.encrypted\) \{\s+await this\.#plain(Write)?\(/);
      }
      ts.forEachChild(node, visit);
    });
    expect(seen.sort()).toEqual(carriers.sort());
    // Streams exist only on some providers, so the constructor defines them.
    checkContract([...carriers, "uploadFile", "downloadFile"], source);
  });

  it("the former path that encrypted nothing is gone", () => {
    for (const file of sources) {
      expect(read(file)).not.toMatch(/encryptedUpload|encryptedDownload|encryptionPassword|\.enc"/);
    }
  });

  it("the passphrase goes only to the password manager and the key derivation", () => {
    for (const file of sources.filter(f => /crypto\/|cloud-gate|encryption-settings/.test(f))) {
      for (const line of read(file).split("\n")) {
        if (/Prefs\.set|\blog(Error)?\(|console\./.test(line)) expect(line).not.toMatch(/passphrase(?!Name)|again\b/);
      }
    }
  });
});

it("what the Cloud Browser calls on the add-on is there", () => {
  const called = [...read("addon/chrome/content/browser-main.js").matchAll(/Zotero\.ZotCloud\.(\w+)\(/g)].map(m => m[1]);
  expect(called).toContain("openWebDAVFolder");
  for (const name of called) expect(read("src/hooks.ts")).toMatch(new RegExp(`\\.${name} = `));
});

describe("texts", () => {
  it("Romanian counts in its three forms", () => {
    const text = read("addon/locale/ro-RO/zotcloud-encryption.ftl");
    for (const form of ["[one]", "[few]", "*[other]"]) expect(text).toContain(form);
    expect(text).toMatch(/\*\[other\].*\{ \$count \} de elemente/);
  });
  const messages = (locale: string) => new Map(read(`addon/locale/${locale}/zotcloud-encryption.ftl`).split(/\n(?=[a-z#])/)
    .filter(block => /^[a-z]/.test(block)).map((block) => {
      const [, id, text] = block.match(/^([\w-]+) = ([\s\S]+)$/)!;
      return [id, [...new Set(text.match(/\$\w+/g))].sort().join()];
    }));

  it("exist in English and Romanian with the same variables, and all are used", () => {
    const english = messages("en-US");
    expect(messages("ro-RO")).toEqual(english);
    const used = new Set(sources.flatMap(f => read(f).match(/zotcloud-enc-[\w-]+/g) || []));
    const byHooks = ["zotcloud-enc-option-note", "zotcloud-enc-disconnect-note"]; // placed with lot/ui
    expect([...used, ...byHooks].filter((id, i, a) => a.indexOf(id) === i).sort()).toEqual([...english.keys()].sort());
  });
});
