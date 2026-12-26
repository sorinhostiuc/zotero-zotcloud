/** Zotero may return children of trashed parents even when getAll excludes Trash. */
export function activeLibraryItems(items: any[]): any[] {
  const available = new Map(items.filter(i => !i.deleted && !i.isFeedItem).map(i => [i.key, i]));
  return Array.from(available.values()).filter(item => {
    const seen = new Set([item.key]);
    let parentKey = item.parentKey;
    while (parentKey) {
      if (seen.has(parentKey)) return false;
      seen.add(parentKey);
      const parent = available.get(parentKey);
      if (!parent) return false;
      parentKey = parent.parentKey;
    }
    return true;
  });
}
