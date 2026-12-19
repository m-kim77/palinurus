/** Injected into the page: how big the document is, in CSS px (the area crops of it can be taken from). */
export function pageSize(): { width: number; height: number } {
  const root = document.documentElement;
  const body = document.body;
  return {
    width: Math.max(root.scrollWidth, body?.scrollWidth ?? 0, window.innerWidth),
    height: Math.max(root.scrollHeight, body?.scrollHeight ?? 0, window.innerHeight),
  };
}
