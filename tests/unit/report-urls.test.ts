
import { expect, it } from 'vitest';
import { toHTML, toMarkdown } from '../../src/lib/agent/batch-report';

it.each([toHTML, toMarkdown])('masks the start address in %s', (render) => {
  const report = render([], { model: 'test', startedAt: 0, url: 'https://example.org/?token=private123' });
  expect(report).toContain('example.org');
  expect(report).not.toContain('private123');
});
