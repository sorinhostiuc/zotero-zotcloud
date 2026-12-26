import { defineConfig } from "zotero-plugin-scaffold";
import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import pkg from "./package.json";
import { deterministicZip } from "./scripts/deterministic-zip.mjs";

export function getRootXpiDestinations(version: string): string[] {
  return ["zotcloud.xpi", `zotcloud-${version}.xpi`];
}

export default defineConfig({
  name: pkg.config.addonName,
  id: pkg.config.addonID,
  namespace: pkg.config.addonRef,
  updateURL: "https://github.com/sorinhostiuc/zotero-zotcloud/releases/latest/download/update.json",
  source: ["src", "addon"],
  dist: ".scaffold/build",
  build: {
    assets: "addon/**/*.*",
    // Keep the file and message names as written; strings are read by name.
    fluent: { prefixFluentMessages: false, prefixLocaleFiles: false, dts: false },
    define: {
      addonName: pkg.config.addonName,
      addonID: pkg.config.addonID,
      addonRef: pkg.config.addonRef,
      addonInstance: pkg.config.addonInstance,
      buildVersion: pkg.version,
    },
    esbuildOptions: [
      {
        entryPoints: ["src/index.ts"],
        bundle: true,
        target: "firefox115",
        outdir: ".scaffold/build/addon",
      },
    ],
    hooks: {
      "build:pack": async (ctx) => {
        const source = resolve(ctx.dist, `${ctx.xpiName}.xpi`);
        // Replace the packed file with one that is byte-identical between builds.
        deterministicZip(resolve(ctx.dist, "addon"), source);
        await Promise.all(
          getRootXpiDestinations(ctx.version).map(destination => (
            copyFile(source, resolve(destination))
          )),
        );
      },
    },
  },
});
