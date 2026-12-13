// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consentHash,
  deriveValues,
  grantedProfile,
  identityHints,
  identityMaskValues,
  labelWarning,
  maskedPreview,
  profileError,
  sanitizeProfile,
  withGrant,
  withoutGrant,
  type IdentityProfile,
} from '../../src/lib/identity/profile';
import { deleteIdentityProfile, grantAutoFill, loadIdentityProfiles, revokeAutoFill, saveIdentityProfile, setDefaultIdentityProfile } from '../../src/lib/identity/store';
import { loadVaultEntries, loadVaultProfiles, lockVault, saveVaultEntries, setupVault, unlockVault, updateVaultEntries, updateVaultProfiles, VAULT_STORAGE_KEY } from '../../src/lib/vault/store';

const localMem = new Map<string, unknown>();
const sessionMem = new Map<string, unknown>();
const area = (mem: Map<string, unknown>) => ({
  get: vi.fn(async (k: string) => (mem.has(k) ? { [k]: mem.get(k) } : {})),
  set: vi.fn(async (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) mem.set(k, structuredClone(v));
  }),
  remove: vi.fn(async (k: string) => mem.delete(k)),
});
vi.stubGlobal('chrome', { storage: { local: area(localMem), session: area(sessionMem) } });

const SITE = 'https://easysign.anyid.go.kr';
const PASSPHRASE = 'correct horse battery';

function profile(over: Partial<IdentityProfile> = {}): IdentityProfile {
  return {
    id: 'p1',
    label: '내 정보',
    name: '홍길동',
    birthDate: '19900101',
    phone: '01012345678',
    carrier: 'KT',
    gender: 'M',
    simpleAuthProviders: ['naver', 'kakao'],
    autoFill: [],
    ...over,
  };
}

beforeEach(() => {
  localMem.clear();
  sessionMem.clear();
});

describe('derived values', () => {
  it('splits an 11-digit phone number into prefix, rest, middle and last', () => {
    const v = deriveValues(profile());

    expect(v.phonePrefix).toBe('010');
    expect(v.phoneRest).toBe('12345678');
    expect(v.phoneMid).toBe('1234');
    expect(v.phoneLast).toBe('5678');
  });

  it('splits a 10-digit phone number with a 3-digit middle', () => {
    const v = deriveValues(profile({ phone: '0111234567' }));

    expect(v.phoneRest).toBe('1234567');
    expect(v.phoneMid).toBe('123');
    expect(v.phoneLast).toBe('4567');
  });

  it('gives the 6-digit birth date and the resident number digit by century and gender', () => {
    expect(deriveValues(profile()).birth6).toBe('900101');
    expect(deriveValues(profile({ gender: 'M' })).rrn7).toBe('1');
    expect(deriveValues(profile({ gender: 'F' })).rrn7).toBe('2');
    expect(deriveValues(profile({ birthDate: '20050315', gender: 'M' })).rrn7).toBe('3');
    expect(deriveValues(profile({ birthDate: '20050315', gender: 'F' })).rrn7).toBe('4');
    expect(deriveValues(profile({ gender: undefined })).rrn7).toBe('');
  });
});

describe('profile validation', () => {
  it('accepts a complete profile', () => {
    expect(profileError(profile())).toBeUndefined();
  });

  it.each([
    ['an impossible date', { birthDate: '19900231' }],
    ['a date in the future', { birthDate: '29990101' }],
    ['a 6-digit date', { birthDate: '900101' }],
    ['a phone number not starting with 01', { phone: '02123456789' }],
    ['a phone number that is too short', { phone: '010123456' }],
    ['an empty label', { label: '  ' }],
  ])('rejects %s', (_what, over) => {
    expect(profileError(profile(over as Partial<IdentityProfile>))).toBeTruthy();
  });

  it.each([
    ['the name used as the label', { label: '홍길동' }],
    ['a label that contains the name', { label: '홍길동 폰' }],
    ['a label that contains the birth date', { label: '900101 계정' }],
    ['a label that contains the phone number', { label: '010-1234-5678' }],
  ])('saves but warns about %s, since the label is shown to the AI', (_what, over) => {
    const p = profile(over as Partial<IdentityProfile>);
    expect(profileError(p)).toBeUndefined();
    expect(labelWarning(p)).toMatch(/shown to the AI/);
  });

  it('has no warning for a label that gives nothing away', () => {
    expect(labelWarning(profile({ label: '엄마 폰' }))).toBeUndefined();
  });

  it('rejects a second profile with the same label, ignoring case', () => {
    const stored = [profile({ id: 'p1', label: 'Mine' })];

    expect(profileError(profile({ id: 'p2', label: 'mine' }), stored)).toMatch(/already exists/);
    expect(profileError(profile({ id: 'p1', label: 'mine' }), stored)).toBeUndefined();
  });

  it('drops malformed stored profiles and unknown providers instead of trusting them', () => {
    expect(sanitizeProfile({ ...profile(), birthDate: 'x' })).toBeNull();
    expect(sanitizeProfile('nope')).toBeNull();
    const cleaned = sanitizeProfile({ ...profile(), simpleAuthProviders: ['naver', 'evil'], carrier: 'XX', origins: [SITE], autoFill: [{ origin: SITE, consentHash: 'h' }, { origin: 'http://www.hometax.go.kr', consentHash: 'h' }] });
    expect(cleaned?.simpleAuthProviders).toEqual(['naver']);
    expect(cleaned?.carrier).toBeUndefined();
    // The site list older versions stored is dropped; a pre-approval over plain http is not kept.
    expect(cleaned).not.toHaveProperty('origins');
    expect(cleaned?.autoFill).toEqual([{ origin: SITE, consentHash: 'h' }]);
  });

  it('drops a stored pre-approval for a site no form is filled on', () => {
    const cleaned = sanitizeProfile({ ...profile(), autoFill: [{ origin: 'https://evil.example', consentHash: 'x' }, { origin: SITE, consentHash: 'y' }] });

    expect(cleaned?.autoFill).toEqual([{ origin: SITE, consentHash: 'y' }]);
  });
});

describe('masking', () => {
  it('masks the common spellings of the phone number and birth date', () => {
    const values = identityMaskValues(profile());

    for (const v of ['01012345678', '010-1234-5678', '010 1234 5678', '12345678', '+821012345678', '19900101', '1990-01-01', '1990.01.01', '900101', '홍길동']) {
      expect(values).toContain(v);
    }
  });

  it('leaves out 4-digit pieces and 2-character names, which also occur as ordinary text', () => {
    const values = identityMaskValues(profile({ name: '김준' }));

    expect(values).not.toContain('1234');
    expect(values).not.toContain('5678');
    expect(values).not.toContain('김준');
    expect(values.every((v) => v.length >= 3)).toBe(true);
  });

  it('shows only a hint of each value on the approval card', () => {
    expect(maskedPreview(profile())).toEqual({ name: '홍*동', birth: '1990****', phone: '010-****-5678' });
    expect(maskedPreview(profile({ name: '김준' })).name).toBe('김*');
  });

  it('hints only labels and sites to the model', () => {
    const text = JSON.stringify(identityHints([profile()]));

    expect(text).toContain('내 정보');
    expect(text).not.toContain('홍길동');
    expect(text).not.toContain('0101');
    expect(text).not.toContain('1990');
  });
});

describe('pre-approval', () => {
  it('gives one site to one profile: approving another moves the grant', () => {
    const two = [profile({ id: 'a', label: 'A' }), profile({ id: 'b', label: 'B' })];

    const first = withGrant(two, 'a', SITE, 'h1');
    const moved = withGrant(first, 'b', SITE, 'h2');

    expect(grantedProfile(first, SITE)?.profile.id).toBe('a');
    expect(grantedProfile(moved, SITE)?.profile.id).toBe('b');
    expect(moved.find((p) => p.id === 'a')?.autoFill).toEqual([]);
    expect(two[0].autoFill).toEqual([]);
  });

  it('does not pre-approve a site no form is filled on', () => {
    const out = withGrant([profile()], 'p1', 'https://other.example', 'h');

    expect(grantedProfile(out, 'https://other.example')).toBeUndefined();
  });

  it('revokes a grant and matches sites exactly', () => {
    const granted = withGrant([profile()], 'p1', SITE, 'h');

    expect(grantedProfile(withoutGrant(granted, 'p1', SITE), SITE)).toBeUndefined();
    expect(grantedProfile(granted, 'https://easysign.anyid.go.kr.evil.example')).toBeUndefined();
  });

  it('fingerprints the consent boxes regardless of order and spacing, and changes when one is added', () => {
    const a = consentHash(['개인정보 수집ㆍ이용 동의', '서비스이용약관 동의']);

    expect(consentHash(['서비스이용약관  동의', ' 개인정보 수집ㆍ이용 동의'])).toBe(a);
    expect(consentHash(['개인정보 수집ㆍ이용 동의', '서비스이용약관 동의', '마케팅 수신 동의'])).not.toBe(a);
  });
});

describe('profiles in the vault', () => {
  it('saves, reloads after lock and unlock, and deletes a profile', async () => {
    await setupVault(PASSPHRASE);
    await saveIdentityProfile(profile());

    await lockVault();
    expect(await loadIdentityProfiles()).toBeNull();
    await unlockVault(PASSPHRASE);

    expect((await loadIdentityProfiles())?.[0].name).toBe('홍길동');
    expect(await deleteIdentityProfile('p1')).toEqual([]);
  });

  it('keeps the ciphertext free of the plain values', async () => {
    await setupVault(PASSPHRASE);
    await saveIdentityProfile(profile());

    const stored = JSON.stringify(localMem.get(VAULT_STORAGE_KEY));

    expect(stored).not.toContain('홍길동');
    expect(stored).not.toContain('01012345678');
  });

  it('refuses an invalid profile and a duplicate label', async () => {
    await setupVault(PASSPHRASE);
    await saveIdentityProfile(profile());

    await expect(saveIdentityProfile(profile({ id: 'p2' }))).rejects.toThrow(/already exists/);
    await expect(saveIdentityProfile(profile({ id: 'p3', label: 'x', phone: '123' }))).rejects.toThrow(/Phone/);
    expect(await loadIdentityProfiles()).toHaveLength(1);
  });

  it('keeps one default at most, through saves and edits', async () => {
    await setupVault(PASSPHRASE);
    await saveIdentityProfile(profile());
    await saveIdentityProfile(profile({ id: 'p2', label: '회사폰', isDefault: true }));
    expect((await loadIdentityProfiles())?.some((p) => p.isDefault)).toBe(false);

    await setDefaultIdentityProfile('p1');
    await setDefaultIdentityProfile('p2');
    await saveIdentityProfile(profile({ id: 'p2', label: '회사폰', phone: '01099998888' }));

    const stored = await loadIdentityProfiles();
    expect(stored?.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['p2']);
    expect(stored?.find((p) => p.id === 'p2')?.phone).toBe('01099998888');
    expect((await setDefaultIdentityProfile(null)).some((p) => p.isDefault)).toBe(false);
  });

  it('carries along a stored profile it cannot read instead of dropping it on the next save', async () => {
    await setupVault(PASSPHRASE);
    await saveIdentityProfile(profile());
    await updateVaultProfiles((raw) => [...raw, { id: 'future', shape: 'from a newer build' }]);

    await grantAutoFill('p1', SITE, 'h');

    expect(await loadIdentityProfiles()).toHaveLength(1);
    expect(await loadVaultProfiles()).toContainEqual({ id: 'future', shape: 'from a newer build' });
  });

  it('keeps profiles when entries are saved or updated, and entries when profiles change', async () => {
    await setupVault(PASSPHRASE);
    await saveIdentityProfile(profile());

    await saveVaultEntries([{ key: 'k', label: 'k', value: 'secret-value', kind: 'secret', origins: ['https://a.example'] }]);
    await updateVaultEntries((es) => [...es, { key: 's', label: 's', value: 'v', kind: 'snippet', origins: ['https://a.example'] }]);
    await grantAutoFill('p1', SITE, 'h');

    expect((await loadVaultEntries())?.map((e) => e.key)).toEqual(['k', 's']);
    expect((await loadIdentityProfiles())?.[0].autoFill).toEqual([{ origin: SITE, consentHash: 'h' }]);
    expect((await revokeAutoFill('p1', SITE))[0].autoFill).toEqual([]);
  });

  it('reads a vault written before profiles existed as having none', async () => {
    await setupVault(PASSPHRASE);
    await saveVaultEntries([{ key: 'k', label: 'k', value: 'secret-value', kind: 'secret', origins: ['https://a.example'] }]);

    expect(await loadIdentityProfiles()).toEqual([]);
    expect(await loadVaultEntries()).toHaveLength(1);
  });

  it('cannot be written while the vault is locked', async () => {
    await setupVault(PASSPHRASE);
    await lockVault();

    await expect(saveIdentityProfile(profile())).rejects.toThrow(/locked/);
  });
});
