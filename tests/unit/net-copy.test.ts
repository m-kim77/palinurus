import { describe, expect, it, vi } from 'vitest';
import type { ConsoleEntry } from '../../src/lib/browser/console';
import type { NetEntry } from '../../src/lib/browser/network';

// The network log listens to the debugger as soon as its module loads.
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
});
const { formatConsole, formatEntries, groupByAction, maskEntry, pathOf, requestText, responseText, toCurl } = await import('../../src/lib/browser/net-copy');

const entry = (over: Partial<NetEntry> = {}): NetEntry => ({
  key: 'k1',
  requestId: 'r1',
  tabId: 1,
  method: 'POST',
  url: 'https://shop.test/api/login?token=abc123&page=2',
  resourceType: 'Fetch',
  startedAt: 1000,
  endedAt: 1120,
  requestHeaders: { 'Content-Type': 'application/json', Cookie: 'session=verysecret', Authorization: 'Bearer tok-999' },
  postData: '{"email":"a@b.test","password":"hunter2"}',
  status: 200,
  statusText: 'OK',
  responseHeaders: { 'content-type': 'application/json', 'set-cookie': 'session=abc; HttpOnly' },
  mimeType: 'application/json',
  encodedSize: 2048,
  responseBody: '{"ok":true,"access_token":"zzz"}',
  ...over,
});

describe('maskEntry', () => {
  it('hides credential headers, secret query values and secret body fields without touching the original', () => {
    const original = entry();
    const masked = maskEntry(original);

    expect(masked.requestHeaders.Cookie).not.toContain('verysecret');
    expect(masked.requestHeaders.Authorization).toMatch(/^Bearer \(redacted/);
    expect(masked.requestHeaders['Content-Type']).toBe('application/json');
    expect(masked.url).not.toContain('abc123');
    expect(masked.url).toContain('page=2');
    expect(masked.postData).not.toContain('hunter2');
    expect(masked.postData).toContain('a@b.test');
    expect(masked.responseBody).not.toContain('zzz');
    expect(masked.responseHeaders?.['set-cookie']).not.toContain('session=abc');
    expect(original.requestHeaders.Cookie).toBe('session=verysecret');
    expect(original.postData).toContain('hunter2');
  });

  it('hides secrets in a redirect target, in URL-valued headers and in headers named like a credential', () => {
    const masked = maskEntry(
      entry({
        redirectedTo: 'https://shop.test/cb?code=1&access_token=leak1',
        requestHeaders: { Referer: 'https://shop.test/reset?token=leak2', 'X-Amz-Security-Token': 'leak3', ':authority': 'shop.test', 'X-Requested-With': 'fetch' },
        responseHeaders: { Location: 'https://user:leak4@shop.test/next#access_token=leak5&state=ok' },
      }),
    );
    const text = JSON.stringify(masked);
    for (const leak of ['leak1', 'leak2', 'leak3', 'leak4', 'leak5']) expect(text, leak).not.toContain(leak);
    expect(masked.requestHeaders[':authority']).toBe('shop.test');
    expect(masked.requestHeaders['X-Requested-With']).toBe('fetch');
    expect(masked.responseHeaders?.Location).toContain('state=ok');
  });

  it('hides credential fields of a multipart form and keeps the other parts', () => {
    const body = ['--b1', 'Content-Disposition: form-data; name="email"', '', 'a@b.test', '--b1', 'Content-Disposition: form-data; name="password"', '', 'hunter2', '--b1--', ''].join('\r\n');
    const masked = maskEntry(entry({ postData: body }));
    expect(masked.postData).not.toContain('hunter2');
    expect(masked.postData).toContain('a@b.test');
    expect(masked.postData).toContain('name="password"');
  });

  it('leaves a binary body as it is', () => {
    const masked = maskEntry(entry({ responseBody: 'AAAA', responseBodyBase64: true }));
    expect(masked.responseBody).toBe('AAAA');
  });
});

describe('formatEntries', () => {
  it('masks by default in every format', () => {
    for (const format of ['summary', 'curl', 'raw', 'har'] as const) {
      const text = formatEntries([entry()], format, { mask: true });
      expect(text, format).not.toContain('verysecret');
      expect(text, format).not.toContain('tok-999');
      expect(text, format).not.toContain('abc123');
    }
  });

  it('keeps secrets when masking is switched off', () => {
    expect(formatEntries([entry()], 'curl', { mask: false })).toContain('session=verysecret');
    expect(formatEntries([entry()], 'raw', { mask: false })).toContain('hunter2');
  });

  it('writes one line per request in the summary, with status, size, time and the AI action', () => {
    const text = formatEntries([entry({ actionLabel: '클릭 [5]' }), entry({ key: 'k2', method: 'GET', url: 'https://shop.test/a', status: undefined, failed: true, errorText: 'net::ERR_FAILED', encodedSize: undefined, endedAt: undefined })], 'summary', { mask: true });
    const lines = text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^POST 200 https:\/\/shop\.test\/api\/login\?token=.*2\.0KB.*120ms.*클릭 \[5\]/);
    expect(lines[1]).toBe('GET FAILED https://shop.test/a · net::ERR_FAILED');
  });

  it('separates several requests in the raw format and puts the request before the response', () => {
    const text = formatEntries([entry(), entry({ key: 'k2', url: 'https://shop.test/second' })], 'raw', { mask: false });
    expect(text.indexOf('POST https://shop.test/api/login')).toBeLessThan(text.indexOf('200 OK'));
    expect(text.split('\n\n==========\n\n')).toHaveLength(2);
  });

  it('produces HAR JSON with the given entries', () => {
    const har = JSON.parse(formatEntries([entry()], 'har', { mask: true }));
    expect(har.log.entries).toHaveLength(1);
    expect(har.log.entries[0].request.method).toBe('POST');
  });
});

describe('request and response text', () => {
  it('pretty-prints a JSON body under the headers', () => {
    expect(requestText(entry())).toContain('"email": "a@b.test"');
    expect(responseText(entry())).toContain('200 OK\ncontent-type: application/json');
  });

  it('describes a failed request and a body that was not kept', () => {
    expect(responseText(entry({ failed: true, errorText: 'net::ERR_ABORTED' }))).toContain('net::ERR_ABORTED');
    expect(responseText(entry({ responseBody: undefined, bodyNote: '(too large)' }))).toContain('(too large)');
  });
});

describe('toCurl', () => {
  it('quotes values for a shell and skips HTTP/2 pseudo headers', () => {
    const curl = toCurl(entry({ requestHeaders: { ':authority': 'shop.test', 'X-Note': "it's" }, postData: undefined, method: 'GET' }));
    expect(curl).not.toContain(':authority');
    expect(curl).toContain(`-H 'X-Note: it'\\''s'`);
    expect(curl).not.toContain('-X');
  });
});

describe('pathOf', () => {
  it('drops the host of the page being watched and keeps other hosts', () => {
    expect(pathOf('https://shop.test/api/a?x=1', 'shop.test')).toEqual({ host: '', path: '/api/a?x=1' });
    expect(pathOf('https://cdn.other.test/lib.js', 'shop.test')).toEqual({ host: 'cdn.other.test', path: '/lib.js' });
    expect(pathOf('data:text/plain,hi', 'shop.test')).toEqual({ host: '', path: 'data:text/plain,hi' });
  });
});

describe('groupByAction', () => {
  it('starts a new group whenever the action changes, and names requests without one', () => {
    const groups = groupByAction([
      entry({ key: 'a' }),
      entry({ key: 'b', actionId: 1, actionLabel: '클릭 [5]' }),
      entry({ key: 'c', actionId: 1, actionLabel: '클릭 [5]' }),
      entry({ key: 'd' }),
      entry({ key: 'e', actionId: 2, actionLabel: '입력 [7]' }),
    ]);
    expect(groups.map((g) => [g.label, g.entries.map((e) => e.key).join('')])).toEqual([
      [undefined, 'a'],
      ['클릭 [5]', 'bc'],
      [undefined, 'd'],
      ['입력 [7]', 'e'],
    ]);
  });
});

describe('formatConsole', () => {
  it('writes one line per message with its level, place and action', () => {
    const rows: ConsoleEntry[] = [
      { id: 1, tabId: 1, at: 0, level: 'error', source: 'exception', text: 'Uncaught TypeError: x is null', url: 'https://shop.test/app.js', line: 12, actionLabel: '클릭 [5]' },
      { id: 2, tabId: 1, at: 0, level: 'warning', source: 'console', text: 'deprecated' },
    ];
    expect(formatConsole(rows, { mask: true })).toBe('[error] Uncaught TypeError: x is null (https://shop.test/app.js:12) · 클릭 [5]\n[warning] deprecated');
  });

  it('hides tokens in logged URLs and "name: value" pairs unless masking is off', () => {
    const rows: ConsoleEntry[] = [
      { id: 1, tabId: 1, at: 0, level: 'error', source: 'console', text: 'GET https://api.test/me?access_token=leak1 failed, Authorization: Bearer leak2, password=leak3', url: 'https://shop.test/a.js?token=leak4' },
    ];
    const masked = formatConsole(rows, { mask: true });
    for (const leak of ['leak1', 'leak2', 'leak3', 'leak4']) expect(masked, leak).not.toContain(leak);
    expect(masked).toContain('https://api.test/me');
    expect(formatConsole(rows, { mask: false })).toContain('leak2');
  });
});
