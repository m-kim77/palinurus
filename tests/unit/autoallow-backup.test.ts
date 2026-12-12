import { beforeEach, describe, expect, it } from 'vitest';
import { reviewPermissions, validPermissionsBackup, type PermissionsBackup } from '../../src/lib/autoallow/backup';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('en'));

const current: PermissionsBackup = { level: 'low', kinds: [], rules: [] };
const rule = { id: 'r1', site: 'https://shop.example.com', text: 'Subscribe', effect: 'allow' as const };

describe('validPermissionsBackup', () => {
  it('reads a level, a custom set and rules from a file, valid parts only', () => {
    expect(validPermissionsBackup({ level: 'custom', kinds: ['pay', 'nope'], rules: [rule, { site: '*.com', text: 'x', effect: 'allow' }] })).toEqual({ level: 'custom', kinds: ['pay'], rules: [rule] });
  });

  it('keeps no custom set for a named level', () => {
    expect(validPermissionsBackup({ level: 'high', kinds: ['pay'], rules: [] })).toEqual({ level: 'high', kinds: [], rules: [] });
  });

  it('is nothing for a file without permissions, or with an unknown level', () => {
    expect(validPermissionsBackup(undefined)).toBeUndefined();
    expect(validPermissionsBackup('x')).toBeUndefined();
    expect(validPermissionsBackup({ level: 'everything', rules: [] })).toBeUndefined();
  });
});

describe('reviewPermissions', () => {
  it('shows a change to "Don\'t ask" as a security change, never silently', () => {
    const changes = reviewPermissions(current, { level: 'full', kinds: [], rules: [] });
    expect(changes).toHaveLength(1);
    expect(changes[0].kind).toBe('autonomy');
    expect(changes[0].summary).toMatch(/Ask every time → Don't ask/);
  });

  it('shows a changed custom set with the kinds that would run right away', () => {
    const changes = reviewPermissions({ level: 'custom', kinds: ['save'], rules: [] }, { level: 'custom', kinds: ['save', 'pay'], rules: [] });
    expect(changes).toHaveLength(1);
    expect(changes[0].summary).toMatch(/Pay \/ buy/);
  });

  it('lists every rule the file would add or remove', () => {
    const changes = reviewPermissions({ ...current, rules: [{ ...rule, id: 'old', text: 'Delete', effect: 'refuse' }] }, { ...current, rules: [rule] });
    expect(changes.map((c) => c.kind)).toEqual(['allowRules', 'allowRules']);
    expect(changes[0].summary).toMatch(/New button rule: https:\/\/shop\.example\.com · "Subscribe" · Run right away/);
    expect(changes[1].summary).toMatch(/Button rule removed: .*"Delete"/);
  });

  it('shows nothing when the file has no permissions or the same ones', () => {
    expect(reviewPermissions(current, undefined)).toEqual([]);
    expect(reviewPermissions({ level: 'high', kinds: [], rules: [rule] }, { level: 'high', kinds: [], rules: [{ ...rule, id: 'other-id' }] })).toEqual([]);
  });
});
