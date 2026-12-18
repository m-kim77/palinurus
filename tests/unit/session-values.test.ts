import { beforeEach, describe, expect, it, vi } from 'vitest';

let store: Record<string, unknown> = {};
const setAccessLevel = vi.fn(async (_opts: { accessLevel: string }) => {});

vi.stubGlobal('chrome', {
  storage: {
    session: {
      setAccessLevel,
      get: vi.fn(async (key?: string | string[] | null) => {
        if (key == null) return { ...store };
        if (typeof key === 'string') return key in store ? { [key]: structuredClone(store[key]) } : {};
        const out: Record<string, unknown> = {};
        for (const k of key) {
          if (k in store) out[k] = structuredClone(store[k]);
        }
        return out;
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) store[k] = structuredClone(v);
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete store[k];
      }),
    },
  },
});

const {
  SESSION_VALUES_KEY,
  clearSessionValues,
  deleteSessionValue,
  ensureTrustedSessionAccess,
  getSessionEntry,
  getSessionValue,
  listSessionValueMeta,
  listSessionValues,
  setSessionValue,
  setSessionValues,
} = await import('../../src/lib/native/session-values');

describe('session-values store (chrome.storage.session)', () => {
  beforeEach(() => {
    store = {};
    setAccessLevel.mockClear();
  });

  it('restricts chrome.storage.session access to TRUSTED_CONTEXTS', async () => {
    await ensureTrustedSessionAccess();
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  });

  it('stores, reads, updates, and deletes session-only key/value entries', async () => {
    await setSessionValue('phone', '010-1234-5678', { label: 'Mobile', type: 'phone', group: 'Personal' });
    await expect(getSessionValue('phone')).resolves.toBe('010-1234-5678');

    const entry = await getSessionEntry('phone');
    expect(entry).toMatchObject({
      value: '010-1234-5678',
      label: 'Mobile',
      type: 'phone',
      group: 'Personal',
      aiVisible: false,
    });
    expect(typeof entry?.updatedAt).toBe('string');

    // Update value while preserving metadata
    await setSessionValue('phone', '010-9999-0000', { label: 'Mobile', type: 'phone', aiVisible: true });
    await expect(getSessionValue('phone')).resolves.toBe('010-9999-0000');
    await expect(getSessionEntry('phone')).resolves.toMatchObject({ aiVisible: true });

    await deleteSessionValue('phone');
    await expect(getSessionValue('phone')).resolves.toBeUndefined();
  });

  it('lists metadata without leaking raw values', async () => {
    await setSessionValue('k1', 'secret-phone', { label: 'Phone', type: 'phone' });
    await setSessionValue('k2', 'secret-email', { label: 'Email', type: 'email', aiVisible: true });

    const all = await listSessionValues();
    expect(Object.keys(all)).toEqual(['k1', 'k2']);

    const meta = await listSessionValueMeta();
    expect(meta).toHaveLength(2);
    expect(meta[0]).toMatchObject({ key: 'k1', label: 'Phone', type: 'phone', aiVisible: false });
    expect('value' in meta[0]).toBe(false);
    expect(JSON.stringify(meta)).not.toContain('secret-phone');
    expect(JSON.stringify(meta)).not.toContain('secret-email');
  });

  it('persists across panel close/reopen and clears all values on session end without touching other session keys', async () => {
    store['chat:window:1'] = { messages: ['keep me'] };
    store['vaultKey'] = 'keep-vault-key';

    await setSessionValue('addr', 'Seoul', { label: 'Address', type: 'address' });
    // Simulated panel close/reopen: storage.session retains the value.
    await expect(getSessionValue('addr')).resolves.toBe('Seoul');
    expect(SESSION_VALUES_KEY in store).toBe(true);

    // Session end wipes all session values but keeps unrelated chrome.storage.session data.
    await clearSessionValues();
    await expect(getSessionValue('addr')).resolves.toBeUndefined();
    await expect(listSessionValues()).resolves.toEqual({});
    expect(store['chat:window:1']).toEqual({ messages: ['keep me'] });
    expect(store['vaultKey']).toBe('keep-vault-key');
  });

  it('clears only one owner\'s values and mask references when given an owner', async () => {
    const entry = (value: string) => ({ value, label: 'L', type: 'text' as const, aiVisible: false, updatedAt: '2026-01-01T00:00:00Z' });
    await setSessionValues([{ id: 'a', ...entry('A') }], 'sA', () => {});
    await setSessionValues([{ id: 'b', ...entry('B') }], 'sB', () => {});
    store['personalSessionMaskRefs'] = { sA: { vault: [], session: ['a'] }, sB: { vault: [], session: ['b'] } };

    await clearSessionValues('sA');

    expect(Object.keys(await listSessionValues())).toEqual(['b']);
    expect(store['personalSessionMaskRefs']).toEqual({ sB: { vault: [], session: ['b'] } });
    await clearSessionValues('sB');
    expect(SESSION_VALUES_KEY in store).toBe(false);
    expect('personalSessionMaskRefs' in store).toBe(false);
  });

  it('ensures TRUSTED_CONTEXTS before writing values', async () => {
    await setSessionValue('name', 'Kim');
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  });
});
