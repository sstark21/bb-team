// Pure: imported by the page (no node modules here).
/** Task titles proposed for a call's thread: the unchecked `- [ ]` items of the newest message that has any. */
export function proposedTasks(texts: string[]): string[] {
  for (const text of [...texts].reverse()) {
    const items = [...text.matchAll(/^[ \t]*[-*][ \t]+\[ \][ \t]+(.+)$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
    if (items.length) return items;
  }
  return [];
}
