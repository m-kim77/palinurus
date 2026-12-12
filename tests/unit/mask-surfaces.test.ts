import { describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import { maskedPolicy, policyFor } from '../../src/lib/mask';

type Handler = (source: { tabId?: number }, method: string, params: unknown) => void;
const handlers: Handler[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: (h: Handler) => handlers.push(h) }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
});
const { consoleLog } = await import('../../src/lib/browser/console');
const { briefSection } = await import('../../src/lib/read/brief');
const { securityHeadersTool } = await import('../../src/lib/agent/recon-tools');
const { TabScope } = await import('../../src/lib/browser/tabscope');
const emit = (tabId: number, method: string, params: unknown) => handlers.forEach((h) => h({ tabId }, method, params));

const CANARY = 'cnryA1sD2fG3hJ4k';
const ctx = { rawSites: [] as string[] };

describe('console lines and JavaScript errors', () => {
  it('hides credentials in the message and the script address', () => {
    const t0 = Date.now();
    emit(41, 'Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', lineNumber: 1, url: `https://x.test/app.js?token=${CANARY}`, exception: { description: `Error: auth failed for api_key=${CANARY}` } } });
    emit(41, 'Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: `Bearer ${CANARY}` }] });
    expect(consoleLog.summarize(41, t0, ctx)).not.toContain(CANARY);
    expect(consoleLog.formatQuery(41, {}, ctx)).not.toContain(CANARY);
  });

  it('a query that is part of a hidden value finds nothing', () => {
    emit(42, 'Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: `password=${CANARY}` }] });
    expect(consoleLog.formatQuery(42, { query: CANARY.slice(0, 8) }, ctx)).toMatch(/^No matching console entries/);
  });

  it('hides a token cut off by the length kept at capture', () => {
    emit(43, 'Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: `${'x '.repeat(188)}${CANARY}` }] });
    expect(consoleLog.formatQuery(43, {}, ctx)).not.toContain(CANARY.slice(0, 7));
  });
});

describe('shown briefly', () => {
  it('hides credentials in text that came and went', () => {
    expect(briefSection([{ text: `Your API key: sk-${CANARY}${CANARY}`, ms: 500 }, { text: `token=${CANARY}`, ms: 300 }], maskedPolicy({}))).not.toContain(CANARY);
  });
});

describe('check_security_headers', () => {
  it('masks a mixed-content address before it is cut', () => {
    const doc: NetEntry = { key: 'd', requestId: 'd', tabId: 1, method: 'GET', url: 'https://shop.test/', resourceType: 'Document', startedAt: 1, requestHeaders: {}, status: 200, responseHeaders: { 'content-type': 'text/html' } };
    const img: NetEntry = { ...doc, key: 'i', requestId: 'i', url: `http://cdn.test/${'p'.repeat(80)}?access_token=${CANARY}`, resourceType: 'Image' };
    const out = securityHeadersTool({}, [doc, img], 'https://shop.test/', ctx);
    expect(out.text).toContain('plain http');
    expect(out.text).not.toContain(CANARY.slice(0, 7));
  });
});

describe('list_tabs', () => {
  it('hides credentials in tab addresses unless the tab\'s own site is opened up', () => {
    const tabs = [{ id: 1, alias: 'T1', title: 'x', url: `https://shop.test/cb#access_token=${CANARY}`, current: true }];
    expect(TabScope.describe(tabs, ctx)).not.toContain(CANARY);
    expect(TabScope.describe(tabs, { rawSites: ['shop.test'] })).toContain(CANARY);
    expect(policyFor(tabs[0].url, { rawSites: ['shop.test'] }).raw).toBe(true);
  });
});
