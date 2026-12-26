const LONGEST = 12; // ms
let last = 0;

const now = () => typeof performance !== "undefined" ? performance.now() : Date.now();

/** For long loops: lets Zotero draw and react when the work has taken a moment. */
export async function breathe(): Promise<void> {
  const time = now();
  if (time >= last && time - last < LONGEST) return;
  await new Promise(resolve => setTimeout(resolve, 0));
  last = now();
}
