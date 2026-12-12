import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetEntry } from '../../src/lib/browser/network';
import type { Identity } from '../../src/lib/recon/identity';

// D2: capture keeps the origin and scheme the Authorization was sent to, not the tab's.

vi.mock('../../src/lib/browser/debugger', () => ({
  debuggerManager: { onEvent: () => {}, onDetach: () => {}, attach: async () => {}, send: async () => ({ cookies: [] }) },
}));

const session: Record<string, unknown> = {};
let net: typeof import('../../src/lib/browser/network');
let capture: typeof import('../../src/lib/recon/identity-capture');
let store: typeof import('../../src/lib/recon/identity-store');
let identity: typeof import('../../src/lib/recon/identity');

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
    tabs: { onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
    runtime: { id: 'ext' },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async (k: string) => ({ [k]: session[k] }), set: async (o: Record<string, unknown>) => Object.assign(session, o) },
      onChanged: { addListener: () => {} },
    },
  });
  net = await import('../../src/lib/browser/network');
  capture = await import('../../src/lib/recon/identity-capture');
  store = await import('../../src/lib/recon/identity-store');
  identity = await import('../../src/lib/recon/identity');
});

const entry = (url: string, startedAt: number): NetEntry => ({ key: `7:${startedAt}`, requestId: String(startedAt), tabId: 7, method: 'GET', url, resourceType: 'Fetch', startedAt, requestHeaders: { Authorization: 'Bearer SECRET' } });

beforeEach(() => {
  session[store.IDENTITY_STORAGE_KEY] = [];
  net.networkLog.clear();
});

describe('capturing an identity', () => {
  it('records the https origin of the request that carried the Authorization, even from an http tab', async () => {
    net.networkLog.entries.push(entry('https://api.shop.test/me', 1));
    expect(await capture.captureIdentity(7, 'http://shop.test/', 'B')).toBeUndefined();
    const [saved] = (await store.listIdentities()) as Identity[];
    expect(saved.authorizationOrigin).toBe('https://api.shop.test');
    const r = identity.substituteIdentity({ method: 'GET', url: 'http://shop.test/api', headers: {} }, saved);
    expect(r.ok && r.request.headers.Authorization).toBeUndefined();
  });
});
