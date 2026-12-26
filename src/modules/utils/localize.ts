/**
 * Errors, notices and summaries are written in English where they arise, and
 * the code and the log keep them so. They are translated only where they are
 * shown, with localize(). A text no rule knows is shown as it is.
 */
import { MESSAGES } from "./messages-list";

let bundle: any = null;

function format(id: string, args: Record<string, string>): string | null {
  try {
    if (!bundle) {
      const Ctor = (globalThis as any).Localization || (Zotero.getMainWindow() as any).Localization;
      bundle = new Ctor(["zotcloud-messages.ftl"], true);
    }
    const value = bundle.formatValueSync(`zotcloud-msg-${id}`, args);
    return value ? value.replace(/[\u2068\u2069]/g, "") : null;
  } catch {
    return null;
  }
}

/** The most specific first: the one with the most text of its own. */
const RULES = MESSAGES.map(([id, english]) => {
  const names: string[] = [];
  const pattern = english.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{([abc])\\\}/g, (_, name) => {
    names.push(name);
    return "([\\s\\S]*?)";
  });
  return { id, names, pattern: new RegExp(`^${pattern}$`), weight: english.replace(/\{[abc]\}/g, "").length };
}).sort((a, b) => b.weight - a.weight);

export function localize(text: string, depth = 0): string {
  if (!text || depth > 6) return text;
  const next = (part: string) => localize(part, depth + 1);
  if (text.includes("\n")) return text.split("\n").map(next).join("\n");
  for (const rule of RULES) {
    const found = rule.pattern.exec(text);
    if (!found) continue;
    const args: Record<string, string> = {};
    rule.names.forEach((name, i) => { args[name] = next(found[i + 1]); });
    return format(rule.id, args) ?? text;
  }
  // Several messages in one, then "<file or connection>: <message>", then "<name> (<reason>)".
  for (const separator of [" | ", "; "]) {
    if (!text.includes(separator)) continue;
    const parts = text.split(separator);
    const done = parts.map(next);
    if (done.some((part, i) => part !== parts[i])) return done.join(separator);
  }
  for (let at = text.indexOf(": "); at >= 0; at = text.indexOf(": ", at + 1)) {
    const rest = text.slice(at + 2), done = next(rest);
    if (done !== rest) return `${text.slice(0, at + 2)}${done}`;
  }
  const reason = /^(.*) \(([^()]+)\)$/.exec(text);
  if (reason) {
    const done = next(reason[2]);
    if (done !== reason[2]) return `${reason[1]} (${done})`;
  }
  return text;
}
