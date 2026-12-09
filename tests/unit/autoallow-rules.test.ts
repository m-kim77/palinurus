import { beforeEach, describe, expect, it } from 'vitest';
import {
  BURST_LIMIT,
  BURST_WINDOW_MS,
  DEFAULT_KINDS,
  DURATION_HOURS,
  TOTAL_BURST_LIMIT,
  categoryOf,
  decide,
  matchSite,
  newRule,
  parseAllowSites,
  kindName,
  remainingMs,
  remainingText,
  ruleActive,
  ruleLabel,
  sitePattern,
  type AutoAllowRule,
} from '../../src/lib/autoallow/rules';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const rule = (over: Partial<AutoAllowRule> = {}): AutoAllowRule => ({ sites: ['blog.naver.com', '*.tistory.com'], kinds: ['save', 'send'], startedAt: NOW, until: NOW + HOUR, ...over });
const action = (over: object = {}) => ({ url: 'https://blog.naver.com/post/write', what: '발행', sensitive: false, ...over });

describe('sitePattern', () => {
  it('keeps a host, a host with a port, and a subdomain wildcard', () => {
    expect(sitePattern('blog.naver.com')).toBe('blog.naver.com');
    expect(sitePattern(' Admin.Blog.Naver.com ')).toBe('admin.blog.naver.com');
    expect(sitePattern('*.tistory.com')).toBe('*.tistory.com');
    expect(sitePattern('localhost:3000')).toBe('localhost:3000');
    expect(sitePattern('127.0.0.1:5173')).toBe('127.0.0.1:5173');
  });

  it('takes the host out of a pasted address', () => {
    expect(sitePattern('https://blog.naver.com/PostList.naver?blogId=x')).toBe('blog.naver.com');
    expect(sitePattern('http://localhost:3000/admin')).toBe('localhost:3000');
  });

  it('refuses what would name more than a site', () => {
    for (const bad of ['', '*', '*.*', 'com', '*.com', '*.co.kr', '*.co.uk', 'naver.*', 'blog.*.com', 'a b.com', 'user@naver.com', 'naver.com/*', 'ftp://naver.com', '.naver.com', 'naver..com', '*naver.com']) {
      expect(sitePattern(bad), bad).toBe('');
    }
  });
});

describe('parseAllowSites', () => {
  it('reads sites from lines, commas and spaces, once each, and says which entries it could not use', () => {
    expect(parseAllowSites('blog.naver.com, admin.blog.naver.com\n*.tistory.com  blog.naver.com\n*.com\nhttps://x.example.org/a')).toEqual({
      sites: ['blog.naver.com', 'admin.blog.naver.com', '*.tistory.com', 'x.example.org'],
      invalid: ['*.com'],
    });
  });
});

describe('matchSite', () => {
  const sites = ['blog.naver.com', '*.tistory.com', 'localhost:3000'];

  it('matches a host exactly and a wildcard by its subdomains, and says which entry matched', () => {
    expect(matchSite(sites, 'https://blog.naver.com/x')).toBe('blog.naver.com');
    expect(matchSite(sites, 'https://my.tistory.com/manage')).toBe('*.tistory.com');
    expect(matchSite(sites, 'https://a.b.tistory.com/')).toBe('*.tistory.com');
    expect(matchSite(sites, 'http://localhost:3000/admin')).toBe('localhost:3000');
  });

  it('does not match a subdomain of an exact host, the bare domain of a wildcard, or a look-alike', () => {
    expect(matchSite(sites, 'https://admin.blog.naver.com/')).toBeUndefined();
    expect(matchSite(sites, 'https://tistory.com/')).toBeUndefined();
    expect(matchSite(sites, 'https://eviltistory.com/')).toBeUndefined();
    expect(matchSite(sites, 'https://blog.naver.com.evil.test/')).toBeUndefined();
    expect(matchSite(sites, 'https://evil.test/?u=https://blog.naver.com/')).toBeUndefined();
    expect(matchSite(sites, 'https://blog.naver.com@evil.test/')).toBeUndefined();
  });

  it('holds to the port when the entry names one, and to web pages', () => {
    expect(matchSite(sites, 'http://localhost:4000/')).toBeUndefined();
    expect(matchSite(sites, 'https://blog.naver.com:8443/')).toBeUndefined();
    expect(matchSite(sites, 'https://blog.naver.com:443/')).toBe('blog.naver.com');
    // Plain http is another channel: only where the entry names a port, or on this computer.
    expect(matchSite(sites, 'http://blog.naver.com/')).toBeUndefined();
    expect(matchSite(sites, 'http://x.tistory.com/')).toBeUndefined();
    expect(matchSite(['localhost', '127.0.0.1'], 'http://localhost/')).toBe('localhost');
    expect(matchSite(['localhost', '127.0.0.1'], 'http://127.0.0.1/')).toBe('127.0.0.1');
    expect(matchSite(['intra.example.com:8080'], 'http://intra.example.com:8080/')).toBe('intra.example.com:8080');
    expect(matchSite(['*.tistory.com:8080'], 'http://a.tistory.com:8080/')).toBe('*.tistory.com:8080');
    expect(matchSite(sites, 'file:///blog.naver.com')).toBeUndefined();
    expect(matchSite(sites, 'not a url')).toBeUndefined();
    expect(matchSite(sites, undefined)).toBeUndefined();
  });
});

describe('categoryOf', () => {
  it('sorts a button by what pressing it does', () => {
    expect(categoryOf('저장')).toBe('save');
    expect(categoryOf('Apply changes')).toBe('save');
    expect(categoryOf('승인')).toBe('save');
    expect(categoryOf('발행')).toBe('send');
    expect(categoryOf('전송 (Enter)')).toBe('send');
    expect(categoryOf('Send message')).toBe('send');
    expect(categoryOf('삭제')).toBe('delete');
    expect(categoryOf('Remove post')).toBe('delete');
    expect(categoryOf('결제하기')).toBe('pay');
    expect(categoryOf('Buy now')).toBe('pay');
  });

  it('takes the weightier meaning when a name has two', () => {
    expect(categoryOf('저장 후 결제')).toBe('pay');
    expect(categoryOf('삭제하고 저장')).toBe('delete');
    expect(categoryOf('Confirm order')).toBe('pay');
    expect(categoryOf('Send payment')).toBe('pay');
    expect(categoryOf('저장하고 보내기')).toBe('send');
    expect(categoryOf('Save card')).toBe('pay');
    expect(categoryOf('카드 등록')).toBe('pay');
    expect(categoryOf('Discard and delete')).toBe('delete');
  });

  it('never takes moving money for sending, or an account for something to delete', () => {
    for (const name of ['Send money', 'Send $50', 'Send funds', 'Send Bitcoin', 'Send via PayPal', '코인 전송', '선물 보내기', '포인트 전송', 'Send tip', 'Approve wire', 'Remove card', 'Check out']) expect(categoryOf(name), name).toBe('pay');
    for (const name of ['Delete account', '계정 삭제', '회원 삭제', 'Delete my profile', 'Remove workspace']) expect(categoryOf(name), name).toBe('other');
  });

  it('is not fooled by full-width letters or characters that do not show', () => {
    expect(categoryOf('Ｐａｙ now')).toBe('pay');
    expect(categoryOf('결\u200B제하기')).toBe('pay');
    expect(categoryOf('De\u200Blete post')).toBe('delete');
  });

  it('leaves account, identity and unknown actions to the user', () => {
    for (const name of ['회원 탈퇴', '구독 해지', '본인 인증 요청', 'Deactivate account', 'Unsubscribe', 'Log out', '다음', '']) expect(categoryOf(name), name).toMatch(/^(other|pay)$/);
    expect(categoryOf('회원 탈퇴')).toBe('other');
    expect(categoryOf('다음')).toBe('other');
  });
});

describe('newRule', () => {
  it('makes a rule that ends after the chosen hours', () => {
    const r = newRule('blog.naver.com\n*.tistory.com', ['save', 'send'], 4, NOW);
    expect(r).toEqual({ ok: true, rule: { sites: ['blog.naver.com', '*.tistory.com'], kinds: ['save', 'send'], startedAt: NOW, until: NOW + 4 * HOUR } });
  });

  it('offers 1, 4, 8 and 12 hours and nothing open-ended', () => {
    expect([...DURATION_HOURS]).toEqual([1, 4, 8, 12]);
    for (const hours of [0, 2, 24, Infinity, NaN, -1]) expect(newRule('blog.naver.com', ['save'], hours, NOW).ok, String(hours)).toBe(false);
  });

  it('needs a site and a kind of action, and refuses an entry it cannot read', () => {
    expect(newRule('', ['save'], 1, NOW).ok).toBe(false);
    expect(newRule('blog.naver.com', [], 1, NOW).ok).toBe(false);
    const bad = newRule('blog.naver.com\n*.com', ['save'], 1, NOW);
    expect(bad.ok === false && bad.error).toContain('*.com');
  });

  it('never takes paying as a kind, however it is asked', () => {
    const r = newRule('blog.naver.com', ['save', 'pay' as never, 'other' as never], 1, NOW);
    expect(r.ok && r.rule.kinds).toEqual(['save']);
    expect(newRule('blog.naver.com', ['pay' as never], 1, NOW).ok).toBe(false);
  });

  it('leaves deleting off unless it is ticked', () => {
    expect(DEFAULT_KINDS).not.toContain('delete');
    expect(DEFAULT_KINDS).toEqual(['save', 'send']);
  });
});

describe('ruleActive and remainingMs', () => {
  it('is on until its time, and off from that moment', () => {
    expect(ruleActive(rule(), NOW)).toBe(true);
    expect(ruleActive(rule(), NOW + HOUR - 1)).toBe(true);
    expect(ruleActive(rule(), NOW + HOUR)).toBe(false);
    expect(ruleActive(undefined, NOW)).toBe(false);
    expect(remainingMs(rule(), NOW + HOUR - 5000)).toBe(5000);
    expect(remainingMs(rule(), NOW + 2 * HOUR)).toBe(0);
    expect(remainingMs(undefined, NOW)).toBe(0);
  });

  it('is off when the clock has gone back to before the rule was made', () => {
    expect(ruleActive(rule(), NOW - 30_000)).toBe(true);
    expect(ruleActive(rule(), NOW - 5 * 60_000)).toBe(false);
  });

  it('is off when what was stored is not a rule that could have been made here', () => {
    expect(ruleActive(rule({ until: NOW + 13 * HOUR }), NOW)).toBe(false);
    expect(ruleActive(rule({ until: Infinity }), NOW)).toBe(false);
    expect(ruleActive(rule({ sites: [] }), NOW)).toBe(false);
    expect(ruleActive(rule({ sites: ['*'] }), NOW)).toBe(false);
    expect(ruleActive(rule({ kinds: ['pay' as never] }), NOW)).toBe(false);
    expect(ruleActive({ sites: 'blog.naver.com', kinds: 'save' } as never, NOW)).toBe(false);
  });
});

describe('decide', () => {
  it('allows a ticked kind of action on a listed site while the rule is on', () => {
    expect(decide(rule(), action(), NOW, [])).toEqual({ allow: true, pattern: 'blog.naver.com', category: 'send', until: NOW + HOUR });
    expect(decide(rule(), action({ url: 'https://x.tistory.com/manage', what: '저장' }), NOW, [])).toEqual({ allow: true, pattern: '*.tistory.com', category: 'save', until: NOW + HOUR });
  });

  it('asks when there is no rule or its time is over', () => {
    expect(decide(undefined, action(), NOW, [])).toEqual({ allow: false, reason: 'off' });
    expect(decide(rule(), action(), NOW + HOUR, [])).toEqual({ allow: false, reason: 'expired' });
  });

  it('asks on a site that is not listed', () => {
    expect(decide(rule(), action({ url: 'https://cafe.naver.com/' }), NOW, [])).toEqual({ allow: false, reason: 'site' });
    expect(decide(rule(), action({ url: undefined }), NOW, [])).toEqual({ allow: false, reason: 'site' });
  });

  it('asks for a kind that is not ticked, and deleting only when it is', () => {
    expect(decide(rule(), action({ what: '삭제' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(rule({ kinds: ['delete'] }), action({ what: '삭제' }), NOW, [])).toMatchObject({ allow: true, category: 'delete' });
    expect(decide(rule({ kinds: ['delete'] }), action({ what: '발행' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it('always asks for paying, and for what it cannot sort', () => {
    const all = rule({ kinds: ['save', 'send', 'delete'] });
    expect(decide(all, action({ what: '결제하기' }), NOW, [])).toEqual({ allow: false, reason: 'pay' });
    expect(decide(all, action({ what: '저장 후 결제' }), NOW, [])).toEqual({ allow: false, reason: 'pay' });
    expect(decide(all, action({ what: '회원 탈퇴' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it('judges by everything that made the press risky, not by the button\'s name alone', () => {
    // <button data-testid="confirm-delete">Confirm</button>: the name says save, the test id says delete.
    expect(decide(rule(), action({ what: 'Confirm', context: 'confirm-delete' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(rule({ kinds: ['save', 'send', 'delete'] }), action({ what: 'Confirm', context: 'confirm-delete' }), NOW, [])).toMatchObject({ allow: true, category: 'delete' });
    // <form action="/cart/checkout"><button>Submit</button></form>, submitted with Enter.
    expect(decide(rule({ kinds: ['save', 'send', 'delete'] }), action({ what: 'Submit (Enter)', context: 'Submit · order-form · /cart/checkout' }), NOW, [])).toEqual({ allow: false, reason: 'pay' });
    expect(decide(rule(), action({ what: 'Save', context: 'btn-unsubscribe' }), NOW, [])).toEqual({ allow: false, reason: 'pay' });
  });

  it('lets a file go to a listed site only when file upload is ticked', () => {
    const upload = action({ what: 'photo.png → blog.naver.com', upload: true, sensitive: true });
    expect(decide(rule(), upload, NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(rule({ kinds: ['upload'] }), upload, NOW, [])).toEqual({ allow: true, pattern: 'blog.naver.com', category: 'upload', until: NOW + HOUR });
    expect(decide(rule({ kinds: ['upload'] }), { ...upload, url: 'https://evil.test/' }, NOW, [])).toEqual({ allow: false, reason: 'site' });
    // Ticking upload does not tick anything else, and a file's name is not read as a button's.
    expect(decide(rule({ kinds: ['upload'] }), action({ what: '발행' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(rule({ kinds: ['upload'] }), { ...upload, what: 'payment-receipt.pdf → blog.naver.com' }, NOW, [])).toMatchObject({ allow: true });
  });

  it('stops when too much was let through within a minute, whatever the buttons were called', () => {
    expect(decide(rule(), action(), NOW, [], TOTAL_BURST_LIMIT - 1)).toMatchObject({ allow: true });
    expect(decide(rule(), action(), NOW, [], TOTAL_BURST_LIMIT)).toEqual({ allow: false, reason: 'burst' });
  });

  it('always asks when a password or payment field is involved', () => {
    expect(decide(rule(), action({ sensitive: true }), NOW, [])).toEqual({ allow: false, reason: 'sensitive' });
  });

  it('stops when the same button was let through ten times within a minute', () => {
    const times = (n: number, ago: number) => Array.from({ length: n }, (_, i) => NOW - ago - i);
    expect(decide(rule(), action(), NOW, times(BURST_LIMIT - 1, 1000))).toMatchObject({ allow: true });
    expect(decide(rule(), action(), NOW, times(BURST_LIMIT, 1000))).toEqual({ allow: false, reason: 'burst' });
    // Older presses do not count.
    expect(decide(rule(), action(), NOW, times(BURST_LIMIT, BURST_WINDOW_MS + 1))).toMatchObject({ allow: true });
    expect(BURST_LIMIT).toBe(10);
    expect(BURST_WINDOW_MS).toBe(60_000);
  });
});

describe('ruleLabel', () => {
  it('names the entry, the kind and the end time, for the record and for the agent', () => {
    const label = ruleLabel('*.tistory.com', 'send', new Date(2027, 0, 5, 18, 30).getTime());
    expect(label).toContain('*.tistory.com');
    expect(label).toContain('18:30');
    expect(label).toMatch(/publish|send/i);
  });
});

describe('remainingText and kindName', () => {
  it('says the time left in hours and minutes, rounded up so it never reads as over too soon', () => {
    expect(remainingText(4 * HOUR)).toBe('4시간');
    expect(remainingText(3 * HOUR + 11 * 60_000 + 1)).toBe('3시간 12분');
    expect(remainingText(12 * 60_000)).toBe('12분');
    expect(remainingText(59_001)).toBe('1분');
    expect(remainingText(45_000)).toBe('45초');
    expect(remainingText(-5)).toBe('0초');
    setLang('en');
    expect(remainingText(3 * HOUR + 12 * 60_000)).toBe('3 h 12 min');
  });

  it('names each kind of action', () => {
    expect(['save', 'send', 'delete', 'upload', 'pay', 'other'].map((k) => kindName(k as never))).toEqual(['저장·적용', '발행·전송', '삭제', '파일 올리기', '결제·구매', '그 밖']);
  });
});
