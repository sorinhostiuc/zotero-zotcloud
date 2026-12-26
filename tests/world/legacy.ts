import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Source of an earlier version, taken unmodified from its git tag, so tests
 * can run the real old engine. null when the tag is not in this clone.
 */
export function oldVersion(tag: string): string | null {
  const root = join(__dirname, "../..");
  const cache = join(root, "tests/.legacy");
  const target = join(cache, tag.replace(/\W+/g, "-"));
  if (!existsSync(target)) {
    mkdirSync(cache, { recursive: true });
    const temporary = mkdtempSync(join(cache, "tmp-"));
    try {
      const archive = execFileSync("git", ["archive", tag, "src", "package.json"], { cwd: root, maxBuffer: 1e8, stdio: ["ignore", "pipe", "ignore"] });
      execFileSync("tar", ["-x", "-C", temporary], { input: archive });
      renameSync(temporary, target);
    } catch {
      rmSync(temporary, { recursive: true, force: true });
      if (!existsSync(target)) return null;
    }
  }
  return join(target, "src");
}

export const OLD_VERSIONS = ["v0.1.11", "local/0.1.12-rc.1"];
