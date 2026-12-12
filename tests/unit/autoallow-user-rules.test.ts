import { beforeEach, describe, expect, it } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { MAX_RULES, matchingRules, normalizeRuleSite, ruleFromCard, ruleMatches, ruleSummary, validRule, validRules, type UserRule } from '../../src/lib/autoallow/user-rules';

const rule = (over: Partial<UserRule> = {}): UserRule => ({ id: 'r1', site: 'https://shop.example.com', text: 'subscribe', effect: 'allow', ...over });

beforeEach(() => setLang('en'));

describe('normalizeRuleSite', () => {
  it('takes an origin or *.domain, lowercased', () => {
    expect(normalizeRuleSite('https://Shop.Example.com')).toBe('https://shop.example.com');
    expect(normalizeRuleSite('http://localhost:3000')).toBe('http://localhost:3000');
    expect(normalizeRuleSite('*.Example.com')).toBe('*.example.com');
    expect(normalizeRuleSite('shop.example.com')).toBe('https://shop.example.com');
  });

  it('refuses paths, logins, other schemes, a bare top-level domain and wildcards elsewhere', () => {
    for (const bad of ['', 'https://a.com/x', 'https://u:p@a.com', 'ftp://a.com', '*.com', '*', 'a.*.com', '*.a.com/x', 'chrome://settings', 'com', '*.exa mple.com', 'javascript:alert(1)']) expect(normalizeRuleSite(bad), bad).toBe('');
  });
});

describe('validRule', () => {
  it('keeps a rule with a site, at least two characters of text and a known effect', () => {
    expect(validRule({ id: 'x', site: '*.Example.com', text: '  Subscribe ', effect: 'refuse' })).toEqual({ id: 'x', site: '*.example.com', text: 'Subscribe', effect: 'refuse' });
  });

  it('drops anything else', () => {
    for (const bad of [null, 'x', { site: 'https://a.com', text: 'a', effect: 'allow' }, { site: 'https://a.com', text: 'ok', effect: 'maybe' }, { site: 'nope', text: 'ok', effect: 'allow' }, { site: 'https://a.com', text: 5, effect: 'allow' }])
      expect(validRule(bad), JSON.stringify(bad)).toBeNull();
  });

  it('gives a rule without an id one', () => {
    expect(validRule({ site: 'https://a.com', text: 'ok', effect: 'ask' })?.id).toMatch(/.+/);
  });

  it('cuts the text to a sane length', () => {
    expect(validRule({ site: 'https://a.com', text: 'x'.repeat(500), effect: 'ask' })?.text.length).toBe(200);
  });
});

describe('validRules', () => {
  it('keeps only valid rules, without duplicates, up to the limit', () => {
    const many = Array.from({ length: MAX_RULES + 5 }, (_, i) => ({ id: `r${i}`, site: 'https://a.com', text: `button ${i}`, effect: 'allow' }));
    expect(validRules(many)).toHaveLength(MAX_RULES);
    expect(validRules([rule(), rule({ id: 'r2' }), { bad: true }])).toEqual([rule()]);
    expect(validRules('nope')).toEqual([]);
  });
});

describe('ruleMatches', () => {
  it('matches the exact origin and a name that contains the text, case-insensitively', () => {
    expect(ruleMatches(rule(), 'https://shop.example.com/a?b', 'SUBSCRIBE now')).toBe(true);
    expect(ruleMatches(rule(), 'http://shop.example.com/', 'Subscribe')).toBe(false);
    expect(ruleMatches(rule(), 'https://evil.shop.example.com/', 'Subscribe')).toBe(false);
    expect(ruleMatches(rule(), 'https://shop.example.com/', 'Buy')).toBe(false);
  });

  it('matches *.domain on the domain itself and its subdomains, never a look-alike', () => {
    const wide = rule({ site: '*.example.com' });
    expect(ruleMatches(wide, 'https://example.com/', 'Subscribe')).toBe(true);
    expect(ruleMatches(wide, 'https://a.b.example.com/', 'Subscribe')).toBe(true);
    expect(ruleMatches(wide, 'https://badexample.com/', 'Subscribe')).toBe(false);
    expect(ruleMatches(wide, 'https://example.com.evil.io/', 'Subscribe')).toBe(false);
  });

  it('is not fooled by full-width letters or characters that do not show', () => {
    expect(ruleMatches(rule(), 'https://shop.example.com/', 'Ｓｕｂｓｃｒｉｂｅ')).toBe(true);
    expect(ruleMatches(rule({ effect: 'refuse' }), 'https://shop.example.com/', 'Sub​scribe')).toBe(true);
  });

  it('never matches a page that is not http(s)', () => {
    expect(ruleMatches(rule({ site: '*.example.com' }), 'file:///example.com', 'Subscribe')).toBe(false);
    expect(ruleMatches(rule(), undefined, 'Subscribe')).toBe(false);
  });
});

describe('matchingRules', () => {
  it('returns every rule for this button on this site', () => {
    const rules = [rule(), rule({ id: 'r2', text: 'buy' }), rule({ id: 'r3', site: '*.example.com', effect: 'refuse' })];
    expect(matchingRules(rules, 'https://shop.example.com/', 'Subscribe').map((r) => r.id)).toEqual(['r1', 'r3']);
  });
});

describe('ruleFromCard', () => {
  it('makes a run-right-away rule from the site and the button name', () => {
    expect(ruleFromCard('https://shop.example.com', ' Subscribe ')).toMatchObject({ site: 'https://shop.example.com', text: 'Subscribe', effect: 'allow', exact: true });
  });

  it('makes none from a name too short or a site that is not one', () => {
    expect(ruleFromCard('https://shop.example.com', 'x')).toBeNull();
    expect(ruleFromCard('', 'Subscribe')).toBeNull();
    expect(ruleFromCard(undefined, 'Subscribe')).toBeNull();
  });
});

describe('hardening against page-chosen names (security review)', () => {
  it('a rule from the card matches the whole button name, not a longer name that contains it', () => {
    const card = ruleFromCard('https://shop.example.com', 'OK')!;
    expect(card).toMatchObject({ text: 'OK', exact: true });
    expect(ruleMatches(card, 'https://shop.example.com/', 'ok')).toBe(true);
    expect(ruleMatches(card, 'https://shop.example.com/', 'OK (Enter)')).toBe(true);
    expect(ruleMatches(card, 'https://shop.example.com/', 'OK (covers [12])')).toBe(true);
    expect(ruleMatches(card, 'https://shop.example.com/', 'OK, pay $900')).toBe(false);
  });

  it('a rule from the card drops the press decorations from the saved name, and is not made from a bare ref', () => {
    expect(ruleFromCard('https://shop.example.com', 'Subscribe (Enter)')?.text).toBe('Subscribe');
    expect(ruleFromCard('https://shop.example.com', 'Delete (covers [12])')?.text).toBe('Delete');
    expect(ruleFromCard('https://shop.example.com', '[12]')).toBeNull();
  });

  it('characters that do not show cannot hide a word from a rule', () => {
    const refuse = rule({ text: 'delete', effect: 'refuse' });
    for (const hidden of ['De­lete', 'De‎lete', 'De‮lete', 'De⁣lete', 'De͏lete', 'Del️ete']) expect(ruleMatches(refuse, 'https://shop.example.com/', hidden), JSON.stringify(hidden)).toBe(true);
  });

  it('a wildcard site matches https pages on the default port only, and takes no address-like domain', () => {
    const wide = rule({ site: '*.example.com' });
    expect(ruleMatches(wide, 'http://a.example.com/', 'Subscribe')).toBe(false);
    expect(ruleMatches(wide, 'https://a.example.com:8443/', 'Subscribe')).toBe(false);
    expect(ruleMatches(wide, 'https://a.example.com/', 'Subscribe')).toBe(true);
    expect(normalizeRuleSite('*.168.1.1')).toBe('');
  });

  it('shows a rule without control or direction characters', () => {
    expect(ruleSummary({ site: 'https://a.com', text: 'Pay‮\n now', effect: 'allow' })).toBe('https://a.com · "Pay now" · Run right away');
  });
});

describe('normalizeRuleSite: a wildcard may not cover other people\'s sites', () => {
  it('refuses a wildcard over a public suffix or a shared host', () => {
    for (const s of ['*.github.io', '*.co.uk', '*.com', '*.vercel.app', '*.seoul.kr', '*.amazonaws.com', '*.s3.amazonaws.com']) expect(normalizeRuleSite(s), s).toBe('');
  });
  it('keeps a wildcard over a site somebody owns', () => {
    for (const s of ['*.example.com', '*.shop.co.uk', '*.myname.github.io']) expect(normalizeRuleSite(s), s).toBe(s);
  });
});
