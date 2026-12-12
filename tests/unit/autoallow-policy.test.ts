import { beforeEach, describe, expect, it } from 'vitest';
import { ALLOW_KINDS, LEVEL_KINDS, NAMED_LEVELS, SHOWN_KINDS, categoryOf, decide, isAllowKind, isAutonomy, kindName, kindsOf, levelText, policyOf, ruleLabel } from '../../src/lib/autoallow/rules';
import type { UserRule } from '../../src/lib/autoallow/user-rules';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const NOW = 1_800_000_000_000;
const action = (over: object = {}) => ({ url: 'https://shop.example.com/plans', what: 'Subscribe', sensitive: false, ...over });
const rule = (over: Partial<UserRule> = {}): UserRule => ({ id: 'r1', site: 'https://shop.example.com', text: 'subscribe', effect: 'allow', ...over });

describe('the categories the screen talks about', () => {
  it('are six, each with its own chip, in order of weight', () => {
    expect(ALLOW_KINDS).toEqual(['save', 'upload', 'send', 'delete', 'pay', 'account']);
    expect(SHOWN_KINDS).toEqual(ALLOW_KINDS);
    expect(ALLOW_KINDS.map(kindName)).toEqual(['승인·적용', '파일 올리기', '발행·전송', '삭제', '결제·구매', '계정·본인인증']);
  });

  it('sort each chip by its own words', () => {
    expect(categoryOf('저장')).toBe('save');
    expect(categoryOf('Approve')).toBe('save');
    expect(categoryOf('Publish')).toBe('send');
    expect(categoryOf('삭제')).toBe('delete');
    expect(categoryOf('Subscribe')).toBe('pay');
    expect(categoryOf('구독하기')).toBe('pay');
    expect(categoryOf('Buy now')).toBe('pay');
  });

  it('give accounts and identity their own category, apart from what fits no list', () => {
    for (const name of ['회원 탈퇴', '본인 인증 요청', 'Deactivate account', 'Log out', 'Delete account', '계정 삭제', 'Remove workspace', 'Verify identity']) expect(categoryOf(name), name).toBe('account');
    for (const name of ['다음', 'Continue', '']) expect(categoryOf(name), name).toBe('other');
  });

  it('take nothing but the six as a kind', () => {
    for (const k of ALLOW_KINDS) expect(isAllowKind(k)).toBe(true);
    for (const bad of ['other', 'eval', 'request', '', undefined, 'PAY']) expect(isAllowKind(bad), String(bad)).toBe(false);
  });
});

describe('the levels', () => {
  it('are four named ones plus the custom set, starting at asking every time', () => {
    expect(NAMED_LEVELS).toEqual(['low', 'mid', 'high', 'full']);
    expect(isAutonomy('full')).toBe(true);
    expect(isAutonomy('custom')).toBe(true);
    for (const bad of ['all', 'FULL', '', null]) expect(isAutonomy(bad), String(bad)).toBe(false);
  });

  it('"Don\'t ask" runs every category right away, pay and account included, but not uploads', () => {
    expect(LEVEL_KINDS.full).toEqual(['save', 'send', 'delete', 'pay', 'account']);
    expect(decide(policyOf('full'), action(), NOW, [])).toEqual({ allow: true, level: 'full', category: 'pay' });
    expect(decide(policyOf('full'), action({ what: '회원 탈퇴' }), NOW, [])).toMatchObject({ allow: true, category: 'account' });
    expect(decide(policyOf('full'), action({ what: 'a.png → shop.example.com', upload: true }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it('still asks at "Don\'t ask" for password or card forms, data-changing resends and what fits no list', () => {
    expect(decide(policyOf('full'), action({ sensitive: true }), NOW, [])).toEqual({ allow: false, reason: 'sensitive' });
    expect(decide(policyOf('full'), action({ what: 'Resend POST shop.example.com/api', request: true }), NOW, [])).toEqual({ allow: false, reason: 'always' });
    expect(decide(policyOf('full'), action({ what: 'Continue' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it('asks before resends that change data at every level', () => {
    for (const level of NAMED_LEVELS) expect(decide(policyOf(level), action({ what: 'Resend POST a/b', context: 'save', request: true }), NOW, []).allow, level).toBe(false);
  });

  it('keeps the burst limits at "Don\'t ask"', () => {
    expect(decide(policyOf('full'), action(), NOW, [], 30)).toEqual({ allow: false, reason: 'burst' });
  });

  it('a custom set runs exactly the chosen kinds', () => {
    const custom = policyOf('custom', ['pay']);
    expect(decide(custom, action(), NOW, [])).toMatchObject({ allow: true, level: 'custom', category: 'pay' });
    expect(decide(custom, action({ what: '저장' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('custom', ['upload']), action({ what: 'a.png → x', upload: true }), NOW, [])).toMatchObject({ allow: true, category: 'upload' });
  });

  it('take a custom set only for the custom level, and only real kinds from it', () => {
    expect(kindsOf('high', ['pay'])).toEqual(LEVEL_KINDS.high);
    expect(kindsOf('custom', ['pay', 'other', 'eval', 'pay'] as never)).toEqual(['pay']);
    expect(kindsOf('custom', undefined)).toEqual([]);
  });

  it('are described by what they really do', () => {
    expect(levelText('full').name).toBe('묻지 않기');
    expect(levelText('custom').name).toBe('직접 설정');
    expect(levelText('high').desc).toMatch(/결제/);
    expect(levelText('high').desc).toMatch(/계정/);
    expect(levelText('full').desc).toMatch(/비밀번호/);
    expect(levelText('full').desc).toMatch(/JavaScript/);
  });

  it('name the level for the agent', () => {
    expect(ruleLabel('full', 'pay')).toBe("don't ask · pay/buy");
    expect(ruleLabel('custom', 'account')).toBe('custom · account/identity');
  });
});

describe("the user's own rules, checked before the level", () => {
  it('a run-right-away rule lets that button through at the lowest level, and only on its site', () => {
    const policy = policyOf('low', [], [rule()]);
    expect(decide(policy, action(), NOW, [])).toEqual({ allow: true, level: 'low', category: 'pay', rule: rule() });
    expect(decide(policy, action({ url: 'https://other.example.org/' }), NOW, [])).toEqual({ allow: false, reason: 'off' });
    expect(decide(policy, action({ what: 'Buy now' }), NOW, [])).toEqual({ allow: false, reason: 'off' });
  });

  it('"always refuse" wins over everything, the level and other rules included', () => {
    const refuse = rule({ id: 'r2', effect: 'refuse' });
    expect(decide(policyOf('full', [], [rule(), refuse]), action(), NOW, [])).toEqual({ allow: false, reason: 'rule-refuse', rule: refuse });
    expect(decide(policyOf('full', [], [refuse]), action({ sensitive: true }), NOW, [])).toMatchObject({ reason: 'rule-refuse' });
    expect(decide(policyOf('full', [], [refuse]), action({ request: true }), NOW, [])).toMatchObject({ reason: 'rule-refuse' });
  });

  it('"ask first" wins over the level and over run-right-away rules', () => {
    const ask = rule({ id: 'r3', effect: 'ask' });
    expect(decide(policyOf('full', [], [ask]), action(), NOW, [])).toEqual({ allow: false, reason: 'rule-ask', rule: ask });
    expect(decide(policyOf('low', [], [rule(), ask]), action(), NOW, [])).toMatchObject({ allow: false, reason: 'rule-ask' });
  });

  it('cannot let through what is asked at every level', () => {
    const policy = policyOf('low', [], [rule({ text: 'pay' })]);
    expect(decide(policy, action({ what: 'Pay', sensitive: true }), NOW, [])).toEqual({ allow: false, reason: 'sensitive' });
    expect(decide(policy, action({ what: 'Resend POST /pay', request: true }), NOW, [])).toEqual({ allow: false, reason: 'always' });
    expect(decide(policyOf('low', [], [rule({ text: 'png' })]), action({ what: 'a.png → shop.example.com', upload: true }), NOW, [])).toEqual({ allow: false, reason: 'off' });
  });

  it('keeps the burst limits for presses a rule lets through', () => {
    expect(decide(policyOf('low', [], [rule()]), action(), NOW, [], 30)).toEqual({ allow: false, reason: 'burst' });
  });

  it('may let through a button that fits no list, since the user named it', () => {
    expect(decide(policyOf('low', [], [rule({ text: 'continue' })]), action({ what: 'Continue' }), NOW, [])).toMatchObject({ allow: true, category: 'other' });
  });
});

describe('a run-right-away rule and weightier presses (security review)', () => {
  it('does not let through a press weightier than what its own text names', () => {
    const ok = rule({ text: 'ok' });
    expect(decide(policyOf('low', [], [ok]), action({ what: 'OK, pay $900' }), NOW, [])).toEqual({ allow: false, reason: 'off' });
    expect(decide(policyOf('low', [], [ok]), action({ what: 'OK delete account' }), NOW, [])).toEqual({ allow: false, reason: 'off' });
    expect(decide(policyOf('low', [], [ok]), action({ what: 'OK' }), NOW, [])).toMatchObject({ allow: true, category: 'other' });
  });

  it('still lets through a press of the same weight, as for "Subscribe"', () => {
    expect(decide(policyOf('low', [], [rule()]), action({ what: 'Subscribe' }), NOW, [])).toMatchObject({ allow: true, category: 'pay' });
    expect(decide(policyOf('low', [], [rule({ text: 'post' })]), action({ what: 'Delete post' }), NOW, [])).toEqual({ allow: false, reason: 'off' });
  });
});
