import { describe, expect, it, vi } from 'vitest';
import { EASYSIGN_ADAPTER } from '../../src/lib/identity/adapters';
import { runIdentityFill, SubmitLimiter, type IdentityBrowser, type IdentityDeps } from '../../src/lib/identity/fill';
import { LaneStore } from '../../src/lib/lane';

vi.stubGlobal('chrome', {
  storage: { local: {}, session: { set: async () => {}, get: async () => ({}) } },
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
});
let entries: unknown[] | null = null;
vi.mock('../../src/lib/vault/store', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/vault/store')>()),
  loadVaultEntries: async () => entries,
  getVaultStatus: async () => 'locked',
}));

const { performUntimed } = await import('../../src/lib/agent/action');

describe('fill_saved when the lane is locked while the unlock question is open', () => {
  it('does not fill and is declined', async () => {
    let locked = false;
    entries = null;
    const fillSaved = vi.fn(async () => {});
    const browser = {
      tabId: 1,
      refOriginInfo: async () => ({ ok: true, origin: 'https://example.com', tag: 'input', inputType: 'text' }),
      tab: async () => ({ id: 1, url: 'https://example.com/' }),
      fillSaved,
      type: vi.fn(async () => ''),
    };
    const unlockVault = async () => {
      entries = [{ key: 'id', label: 'id', value: 'me', kind: 'snippet', origins: ['https://example.com'] }];
      locked = true;
      return true;
    };
    const res = await performUntimed('fill_saved', { ref: 1, key: 'id' }, { browser: browser as never, vision: false, unlockVault, savedInfoLocked: () => locked } as never);
    expect(res).toMatchObject({ status: 'declined' });
    expect(fillSaved).not.toHaveBeenCalled();
    expect(browser.type).not.toHaveBeenCalled();
  });
});

describe('runIdentityFill when the lane is locked while the card is open', () => {
  it('writes nothing and is declined', async () => {
    const browser: IdentityBrowser = {
      identityProbe: vi.fn(async () => ({ matched: true, origin: 'https://easysign.anyid.go.kr', providers: [], consents: [], unknownConsents: 0, hasSubmit: false, blockers: [] })),
      identityFill: vi.fn(async () => ({ ok: true, origin: '', filled: 1 })),
    };
    const deps: IdentityDeps = {
      adapters: [EASYSIGN_ADAPTER],
      loadProfiles: async () => [{ id: 'p1', label: 'me', name: 'A', birthDate: '19900101', phone: '01012345678', simpleAuthProviders: [], autoFill: [] }],
      grant: async () => {},
      registerSecrets: () => {},
      limiter: new SubmitLimiter(),
      now: () => 1,
    };
    let locked = false;
    const confirm = vi.fn(async () => {
      locked = true;
      return { choice: 'once' as const, profileId: 'p1' };
    });
    const out = await runIdentityFill({ browser, mode: 'agent', confirm, isLocked: () => locked }, deps);
    expect(out).toMatchObject({ ok: false, declined: true });
    expect(browser.identityFill).not.toHaveBeenCalled();
  });
});

describe('locking a lane', () => {
  it('tells the panel, once, so it can take back the lane’s open cards', () => {
    const store = new LaneStore();
    const lane = store.open({ kind: 'mcp', session: 's1', client: 'Claude Code' });
    const seen: string[] = [];
    store.onLocked((id) => seen.push(id));
    store.setSavedInfoLocked(lane.id, true);
    store.setSavedInfoLocked(lane.id, true);
    store.setSavedInfoLocked(lane.id, false);
    expect(seen).toEqual([lane.id]);
  });
});
