/**
 * Canary table: every text builder a tool uses is fed data that carries a distinct canary in each
 * channel, called with and without search arguments that are prefixes of a canary and with limits
 * that cut through one. No canary, and no run of more than 6 of its characters, may come out.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';

type Handler = (source: { tabId?: number }, method: string, params: unknown) => void;
const handlers: Handler[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: (h: Handler) => handlers.push(h) }, onDetach: { addListener: () => {} }, sendCommand: () => Promise.resolve() },
  tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
});
const { listRequestsText, requestDetailText } = await import('../../src/lib/agent/request-tools');
const { inspectRequestText } = await import('../../src/lib/agent/inspect-request');
const { endpointMapTool, securityHeadersTool } = await import('../../src/lib/agent/recon-tools');
const { buildHar } = await import('../../src/lib/recon/har');
const { framesText, socketsText, readFrameArgs } = await import('../../src/lib/recon/frames');
const { storageText, readStorageArgs } = await import('../../src/lib/recon/storage');
const { searchSources, sourceSearchText, readSourceSearchArgs, maskSourceText } = await import('../../src/lib/recon/sources');
const { consoleLog } = await import('../../src/lib/browser/console');
const { briefSection } = await import('../../src/lib/read/brief');
const { TabScope } = await import('../../src/lib/browser/tabscope');
const { dialogs } = await import('../../src/lib/browser/dialogs');
const { policyFor } = await import('../../src/lib/mask');

const C = {
  urlQuery: 'cnUQ7x9Kd2Lm4Pq8',
  reqHeader: 'cnRH3v5Bn7Mc9Xz1',
  apiKeyHeader: 'cnAK4t6Yu8Io0Pa2',
  resHeader: 'cnSH5r7Ty9Ui1Op3',
  jsonBody: 'cnJB6e8Wq0Er2Ty4',
  formBody: 'cnFB7w9Qe1Rt3Yu5',
  cookie: 'cnCK8q0Wa2Sd4Fg6',
  local: 'cnLS9z1Xc3Vb5Nm7',
  session: 'cnSS0m2Nb4Vc6Xz8',
  consoleLine: 'cnCL1p3Lo5Ki7Ju9',
  thrown: 'cnTE2o4Ik6Uj8Yh0',
  tabUrl: 'cnTU3i5Ju7Hy9Gt1',
  sourceQuoted: 'cnSQ4u6Hy8Gt0Fr2',
  sourceAssign: 'cnSA5y7Gt9Fr1De3',
  wsFrame: 'cnWF6t8Fr0De2Sw4',
  wsUrl: 'cnWU7r9De1Sw3Aq5',
  brief: 'cnBR8e0Sw2Aq4Zx6',
  dialog: 'cnDG9w1Aq3Zx5Cv7',
} as const;
const ALL = Object.values(C);
const MASKED = { rawSites: [] as string[] };
const RAW = { rawSites: ['shop.test'] };

/** Every run of 7 characters of every canary, case ignored; one of them in a result is a leak. */
function leaks(text: string, canaries: readonly string[] = ALL): string[] {
  return canaries.flatMap((c) => {
    const lower = text.toLowerCase();
    const parts = Array.from({ length: c.length - 6 }, (_, i) => c.slice(i, i + 7).toLowerCase());
    return parts.some((p) => lower.includes(p)) ? [c] : [];
  });
}

/** Search arguments: none, and prefixes of a canary (4 and 8 characters). */
const prefixes = (c: string) => ['', c.slice(0, 4), c.slice(0, 8)];

function entry(over: Partial<NetEntry> = {}): NetEntry {
  return {
    key: 'r1',
    requestId: '1',
    tabId: 1,
    method: 'POST',
    url: `https://shop.test/api/login?access_token=${C.urlQuery}&page=2`,
    resourceType: 'Fetch',
    startedAt: 1,
    endedAt: 2,
    requestHeaders: { Authorization: `Bearer ${C.reqHeader}`, 'X-Api-Key': C.apiKeyHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
    postData: `user=ann&password=${C.formBody}`,
    status: 200,
    responseHeaders: { 'Set-Cookie': `sid=${C.resHeader}; Path=/; HttpOnly`, 'Content-Type': 'application/json' },
    mimeType: 'application/json',
    responseBody: JSON.stringify({ ok: true, session: { token: C.jsonBody } }),
    ...over,
  };
}

const doc = entry({ key: 'r2', requestId: '2', method: 'GET', resourceType: 'Document', url: `https://shop.test/account?session=${C.tabUrl}`, postData: undefined, responseBody: '<html></html>', mimeType: 'text/html', responseHeaders: { 'Content-Security-Policy': "default-src 'self'", 'Set-Cookie': `sid=${C.resHeader}` } });
const entries = [entry(), doc];

describe('recorded requests: list_requests, get_request, inspect_request, endpoint_map, security headers, HAR', () => {
  it.each(prefixes(C.urlQuery))('list_requests with query %j shows no canary', (query) => {
    expect(leaks(listRequestsText(entries, { query }, MASKED))).toEqual([]);
  });

  it.each([200, 220, 260, 4000])('get_request with max_body %i shows no canary', (maxBody) => {
    expect(leaks(requestDetailText(entry(), { ctx: MASKED, maxBody }))).toEqual([]);
  });

  it.each(prefixes(C.urlQuery))('inspect_request with query %j shows no canary', (q) => {
    expect(leaks(inspectRequestText(entries, 1, q || 'login', MASKED))).toEqual([]);
  });

  it('endpoint_map and check_security_headers show no canary', () => {
    expect(leaks(endpointMapTool({}, entries).text)).toEqual([]);
    expect(leaks(securityHeadersTool({}, entries, doc.url, MASKED).text)).toEqual([]);
  });

  it('the HAR export holds no canary', () => {
    expect(leaks(JSON.stringify(buildHar(entries, { rawSites: [] })))).toEqual([]);
  });

  it('on a site the user opened up the values are shown, typed secrets still hidden', () => {
    const typed = { ...RAW, mask: (s: string) => s.split(C.formBody).join('••••') };
    const text = requestDetailText(entry(), { ctx: typed, maxBody: 4000 });
    expect(text).toContain(C.reqHeader);
    expect(text).toContain(C.jsonBody);
    expect(leaks(text, [C.formBody])).toEqual([]);
  });

  it('a request sent as a saved identity is never shown raw, even on an opened-up site', () => {
    const text = requestDetailText(entry({ asIdentity: 'user B' }), { ctx: RAW, maxBody: 4000 });
    expect(leaks(text, [C.reqHeader, C.apiKeyHeader, C.jsonBody])).toEqual([]);
  });
});

describe('WebSocket: list_sockets and get_frames', () => {
  const text = JSON.stringify({ type: 'auth', token: C.wsFrame });
  const conn = {
    id: 'w1', tabId: 1, requestId: '9', kind: 'websocket' as const, url: `wss://chat.test/ws?token=${C.wsUrl}`, openedAt: 1, frames: [{ seq: 1, direction: 'sent' as const, at: 1, opcode: 1, length: text.length, binary: false, text }],
    dropped: 0, secrets: [], sent: 1, received: 0, lastAt: 1,
  };

  it('list_sockets shows no canary', () => {
    expect(leaks(socketsText([conn], 0, MASKED))).toEqual([]);
  });

  it.each([...prefixes(C.wsFrame).map((filter) => ({ filter, max: 2000 })), { filter: '', max: 30 }, { filter: '', max: 40 }])('get_frames %j shows no canary', ({ filter, max }) => {
    const args = readFrameArgs({ id: 'w1', filter, max_chars: max });
    expect(leaks(framesText(conn, { ...args, maxChars: max }, MASKED))).toEqual([]);
  });
});

describe('get_storage', () => {
  const input = {
    cookies: [{ name: 'sid', value: C.cookie, domain: 'shop.test', path: '/', expires: -1, size: 20, httpOnly: true, secure: true }],
    items: [
      { origin: 'https://shop.test', area: 'local' as const, key: 'auth_token', value: C.local },
      { origin: 'https://shop.test', area: 'session' as const, key: 'state', value: JSON.stringify({ refresh_token: C.session }) },
    ],
    notes: [],
  };
  const opts = { rawFor: (url: string) => policyFor(url, MASKED).raw, now: 0, https: true };

  it.each(['', 'sid', 'auth', 'sta'])('filter %j with small and large value limits shows no canary', (filter) => {
    for (const max of [20, 30, 2000]) {
      const args = { ...readStorageArgs({ filter }), maxValueChars: max };
      expect(leaks(storageText(input, args, opts))).toEqual([]);
    }
  });
});

describe('search_sources and get_source', () => {
  const script = `const config = { apiKey: "${C.sourceQuoted}" };\nwindow.authToken = '${C.sourceAssign}';\nfetch('/x');`;
  const sources = [{ id: 's1', url: 'https://shop.test/app.js', text: script }];
  const meta = { unavailable: [], skipped: 0, scripts: 1 };

  it.each([...prefixes(C.sourceQuoted), C.sourceAssign.slice(0, 8), 'apiKey', 'authToken'])('query %j shows no canary', (query) => {
    const args = readSourceSearchArgs(query ? { query } : { preset: 'secrets' });
    if ('error' in args) throw new Error(args.error);
    expect(leaks(sourceSearchText(searchSources(sources, args, { raw: false }), meta))).toEqual([]);
  });

  it('get_source shows no canary', () => {
    expect(leaks(maskSourceText(script))).toEqual([]);
  });
});

describe('console, shown briefly, dialogs and tab addresses', () => {
  it.each(prefixes(C.thrown))('get_console with query %j shows no canary', (query) => {
    const t0 = Date.now();
    for (const h of handlers) {
      h({ tabId: 77 }, 'Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', url: `https://shop.test/app.js?sig=${C.thrown}`, exception: { description: `Error: refused api_key=${C.thrown}` } } });
      h({ tabId: 77 }, 'Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: `token=${C.consoleLine}` }] });
    }
    expect(leaks(consoleLog.formatQuery(77, { query }, MASKED))).toEqual([]);
    expect(leaks(consoleLog.formatQuery(77, { query }, MASKED, 60))).toEqual([]);
    expect(leaks(consoleLog.summarize(77, t0, MASKED))).toEqual([]);
  });

  it('shown briefly shows no canary', () => {
    expect(leaks(briefSection([{ text: `Your password: ${C.brief}`, ms: 400 }], policyFor('https://shop.test/', MASKED)))).toEqual([]);
  });

  it('a dialog message shows no canary', () => {
    dialogs.begin(78);
    for (const h of handlers) h({ tabId: 78 }, 'Page.javascriptDialogOpening', { type: 'alert', message: `token=${C.dialog}` });
    expect(leaks(dialogs.takeNotes(78, policyFor('https://shop.test/', MASKED)).join(' '))).toEqual([]);
    dialogs.end(78);
  });

  it('list_tabs shows no canary in a tab address', () => {
    const tabs = [{ id: 1, alias: 'T1', title: 'Account', url: doc.url, current: true }];
    expect(leaks(TabScope.describe(tabs, MASKED))).toEqual([]);
  });
});
