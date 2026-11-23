import { describe, expect, it } from 'vitest';
import { diffSnapshot } from '../../src/lib/browser/delta';

const page = (opts: { email?: string; focus?: number; checked?: boolean; text?: string; url?: string; extra?: string } = {}) =>
  [
    '<page_snapshot>',
    `URL: ${opts.url ?? 'http://x/'}`,
    'Title: Shop',
    'Viewport: 1200x800, whole page visible',
    ...(opts.focus ? [`Focused: [${opts.focus}]`] : []),
    '',
    'Interactive elements (use the [number] as ref):',
    `[1] textbox "Email"${opts.email ? ` value="${opts.email}"` : ''}`,
    `[2] checkbox "Remember" ${opts.checked ? '(checked)' : '(unchecked)'}`,
    '[3] button "Log in"',
    ...(opts.extra ? [opts.extra] : []),
    '',
    'Visible text — scroll for more, or call get_page_text for the full page:',
    opts.text ?? 'Please log in',
    '</page_snapshot>',
  ].join('\n');

describe('snapshot delta', () => {
  it('reports an unchanged page', () => {
    expect(diffSnapshot(page(), page())).toContain('did not change');
  });

  it('lists only changed values, states and focus', () => {
    const d = diffSnapshot(page(), page({ email: 'a@b.c', focus: 1, checked: true }))!;
    expect(d).toContain('<page_changes>');
    expect(d).toContain('[1] textbox "Email" value="a@b.c"');
    expect(d).toContain('[2] checkbox "Remember" (checked)');
    expect(d).toContain('Focused: [1]');
    expect(d).not.toContain('[3] button');
    expect(d.split('\n')).toHaveLength(6);
  });

  it('needs a full snapshot when elements, text or URL change', () => {
    expect(diffSnapshot(page(), page({ extra: '[4] link "Help" -> /help' }))).toBeNull();
    expect(diffSnapshot(page(), page({ text: 'Welcome back' }))).toBeNull();
    expect(diffSnapshot(page(), page({ url: 'http://x/home' }))).toBeNull();
    // Same line count but a different element at the same position.
    expect(diffSnapshot(page(), page().replace('[3] button "Log in"', '[3] link "Log in"'))).toBeNull();
  });
});

describe('history pruning with deltas', () => {
  it('keeps <page_changes> blocks and the last full snapshot, prunes older full snapshots', async () => {
    const { pruneHistory, OLD_SNAPSHOT } = await import('../../src/lib/agent/history');
    const full = (n: number) => `<page_snapshot>\nURL: http://x/${n}\n</page_snapshot>`;
    const changes = '<page_changes>\n[1] textbox "Email" value="a"\n</page_changes>';
    const h = [
      { role: 'user', content: `Current page:\n${full(1)}\n\nUser request: go` },
      { role: 'assistant', content: '', toolCalls: [] },
      { role: 'tool', toolCallId: 'a', name: 'type', content: `Typed\n\n${changes}` },
      { role: 'assistant', content: '', toolCalls: [] },
      { role: 'tool', toolCallId: 'b', name: 'click', content: `Clicked\n\n${full(2)}` },
      { role: 'assistant', content: '', toolCalls: [] },
      { role: 'tool', toolCallId: 'c', name: 'type', content: `Typed\n\n${changes}` },
    ] as any[];
    const p = pruneHistory(h);
    expect(p[0].content).toContain(OLD_SNAPSHOT);
    expect(p[2].content).toContain('<page_changes>');
    expect(p[4].content).toContain('URL: http://x/2');
    expect(p[6].content).toContain('<page_changes>');
  });
});
