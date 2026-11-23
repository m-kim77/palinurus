import type { PageSnapshot, SnapshotElement } from './injected';

export const SNAPSHOT_OPEN = '<page_snapshot>';
export const SNAPSHOT_CLOSE = '</page_snapshot>';

function q(s: string) {
  return `"${s.replace(/"/g, "'")}"`;
}

export function formatElement(e: SnapshotElement): string {
  let line = `[${e.ref}] ${e.role}${e.inputType ? `(${e.inputType})` : ''}`;
  if (e.name) line += ` ${q(e.name)}`;
  if (e.hint) line += ` {${e.hint}}`;
  if (e.value !== undefined) line += ` value=${q(e.value)}`;
  if (e.checked !== undefined) line += e.checked ? ' (checked)' : ' (unchecked)';
  if (e.expanded !== undefined) line += e.expanded ? ' (expanded)' : ' (collapsed)';
  if (e.disabled) line += ' (disabled)';
  if (e.options?.length) line += ` options=[${e.options.join(' | ')}]`;
  if (e.href) line += ` -> ${e.href}`;
  return line;
}

/** Renders a page snapshot as compact text for the model. */
export function formatSnapshot(s: PageSnapshot): string {
  const lines: string[] = [SNAPSHOT_OPEN];
  lines.push(`URL: ${s.url}`);
  lines.push(`Title: ${s.title}`);
  const maxScroll = Math.max(0, s.scrollHeight - s.viewportHeight);
  const pos = maxScroll === 0 ? 'whole page visible' : `scrolled ${s.scrollY}/${maxScroll}px`;
  lines.push(`Viewport: ${s.viewportWidth}x${s.viewportHeight}, ${pos}`);
  if (s.focused) lines.push(`Focused: [${s.focused}]`);
  lines.push('');
  lines.push('Interactive elements (use the [number] as ref):');
  const inView = s.elements.filter((e) => e.inView);
  const off = s.elements.filter((e) => !e.inView);
  if (!s.elements.length) lines.push('(none)');
  for (const e of inView) lines.push(formatElement(e));
  if (off.length) {
    lines.push('-- off-screen (click/type will scroll to them automatically) --');
    for (const e of off) lines.push(formatElement(e));
  }
  if (s.omitted > 0) lines.push(`(${s.omitted} more elements omitted — scroll to see them)`);
  lines.push('');
  lines.push(`Visible text${s.textTruncated ? ' (truncated)' : ''} — scroll for more, or call get_page_text for the full page:`);
  lines.push(s.text || '(empty)');
  lines.push(SNAPSHOT_CLOSE);
  return lines.join('\n');
}
