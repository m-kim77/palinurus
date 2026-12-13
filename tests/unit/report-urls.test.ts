
import { maskReportUrls, toPlaywright } from '../../src/lib/agent/steps';
import type { CaseResult } from '../../src/lib/agent/batch';
import { expect, it } from 'vitest';
import { shownText, toJSON, toHTML, toMarkdown } from '../../src/lib/agent/batch-report';

it.each([toHTML, toMarkdown])('masks the start address in %s', (render) => {
  const report = render([], { model: 'test', startedAt: 0, url: 'https://example.org/?token=private123' });
  expect(report).toContain('example.org');
  expect(report).not.toContain('private123');
});

it.each(['준비 URL', 'Setup URL'])('protects %s in case text, titles and exported scripts', (label) => {
  const url = 'https://example.org/?page=2&token=private123';
  const meta = { model: 'test', startedAt: 0 };
  const text = label + ': ' + url;
  const row: CaseResult = {
    id: '1', status: 'pass', title: text, text, startUrl: url, endUrl: url + '#access_token=private456',
    answer: url, verdict: url, steps: 0, secs: 0, tools: [], toolErrors: [], netErrors: [], jsErrors: [],
  };
  const script = toPlaywright([{ ...row, steps: [] }], meta);
  for (const output of [shownText(row), toJSON([row], meta), toHTML([row], meta), toMarkdown([row], meta), script]) {
    expect(output).not.toMatch(/private123|private456/);
    expect(output).toContain('page=2');
    expect(output).not.toContain('%29)');
  }
  expect(row.text).toBe(text);
});

it('still exports saved cases that lack a verdict or answer', () => {
  const old = {
    title: 'Old run', text: 'Setup URL: https://example.org/?token=private123', status: 'error',
    tools: [], toolErrors: [], netErrors: [], jsErrors: [],
  } as unknown as CaseResult;
  const meta = { model: 'test', startedAt: 0 };
  for (const render of [toHTML, toMarkdown, toJSON]) {
    const report = render([old], meta);
    expect(report).toContain('Old run');
    expect(report).not.toContain('private123');
  }
});

it('keeps closing brackets around masked URLs without breaking IPv6 or balanced parentheses', () => {
  const paren = maskReportUrls('See (https://example.org/?token=private123)');
  expect(paren).toBe('See (https://example.org/?token=%28redacted%29)');

  const link = maskReportUrls('[docs](https://example.org/?token=private123&next=1)');
  expect(link).toBe('[docs](https://example.org/?token=%28redacted%29&next=1)');

  const ipv6 = maskReportUrls('[https://[::1]:8080/?token=private123]');
  expect(ipv6).toBe('[https://[::1]:8080/?token=%28redacted%29]');

  const wiki = maskReportUrls('(https://en.wikipedia.org/wiki/Foo_(bar)?token=private123)');
  expect(wiki).toBe('(https://en.wikipedia.org/wiki/Foo_(bar)?token=%28redacted%29)');
});
