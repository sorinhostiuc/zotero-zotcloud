/** Texts of the encryption feature: addon/locale/<locale>/zotcloud-encryption.ftl. */
let bundle: any = null;

export function say(id: string, args?: Record<string, string | number>): string {
  try {
    if (!bundle) {
      const Ctor = (globalThis as any).Localization || (Zotero.getMainWindow() as any).Localization;
      bundle = new Ctor(["zotcloud-encryption.ftl"], true);
    }
    const value = bundle.formatValueSync(id, args);
    // Fluent wraps placeables in invisible direction marks.
    return value ? value.replace(/[\u2068\u2069]/g, "") : id;
  } catch {
    return id;
  }
}
