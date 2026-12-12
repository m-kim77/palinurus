import { beforeEach, describe, expect, it } from 'vitest';
import { AUTONOMY_LEVELS, BURST_LIMIT, BURST_WINDOW_MS, DEFAULT_AUTONOMY, LEVEL_KINDS, SHOWN_KINDS, TOTAL_BURST_LIMIT, categoryOf, decide, policyOf, isAutonomy, kindName, levelText, ruleLabel } from '../../src/lib/autoallow/rules';
import { setLang } from '../../src/lib/i18n';

beforeEach(() => setLang('ko'));

const NOW = 1_800_000_000_000;
const action = (over: object = {}) => ({ url: 'https://blog.naver.com/post/write', what: '발행', sensitive: false, ...over });

describe('the three levels', () => {
  it('go from asking every time to asking only where needed, and start at asking every time', () => {
    expect(AUTONOMY_LEVELS).toEqual(['low', 'mid', 'high', 'full', 'custom']);
    expect(DEFAULT_AUTONOMY).toBe('low');
    expect(LEVEL_KINDS.low).toEqual([]);
    expect(LEVEL_KINDS.mid).toEqual(['save', 'upload']);
    expect(LEVEL_KINDS.high).toEqual(['save', 'send', 'delete', 'upload']);
  });

  it('never let paying through below the top level', () => {
    for (const level of ['low', 'mid', 'high'] as const) expect(LEVEL_KINDS[level] as readonly string[], level).not.toContain('pay');
  });

  it('take nothing else for a level', () => {
    expect(isAutonomy('high')).toBe(true);
    for (const bad of ['all', '', undefined, null, 3, 'HIGH']) expect(isAutonomy(bad), String(bad)).toBe(false);
  });

  it('are named by what they still ask about, in our own words', () => {
    expect(levelText('low').name).toBe('매번 묻기');
    expect(levelText('mid').name).toBe('되돌리기 힘든 것만 묻기');
    expect(levelText('high').name).toBe('결제·계정만 묻기');
    for (const level of AUTONOMY_LEVELS) expect(levelText(level).desc.length, level).toBeGreaterThan(10);
  });

  it('show each kind of action once, as done unasked or asked first, with paying always asked', () => {
    expect(SHOWN_KINDS).toEqual(['save', 'upload', 'send', 'delete', 'pay', 'account']);
    for (const level of ['low', 'mid', 'high'] as const) {
      const unasked = SHOWN_KINDS.filter((k) => (LEVEL_KINDS[level] as readonly string[]).includes(k));
      expect(unasked, level).not.toContain('pay');
    }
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
    for (const name of ['Delete account', '계정 삭제', '회원 삭제', 'Delete my profile', 'Remove workspace']) expect(categoryOf(name), name).toBe('account');
  });

  it('is not fooled by full-width letters or characters that do not show', () => {
    expect(categoryOf('Ｐａｙ now')).toBe('pay');
    expect(categoryOf('결\u200B제하기')).toBe('pay');
    expect(categoryOf('De\u200Blete post')).toBe('delete');
  });

  it('leaves account, identity and unknown actions to the user', () => {
    for (const name of ['회원 탈퇴', '구독 해지', '본인 인증 요청', 'Deactivate account', 'Unsubscribe', 'Log out', '다음', '']) expect(categoryOf(name), name).toMatch(/^(account|other|pay)$/);
    expect(categoryOf('회원 탈퇴')).toBe('account');
    expect(categoryOf('다음')).toBe('other');
  });
});

describe('decide', () => {
  it('asks for everything at the lowest level', () => {
    for (const what of ['발행', '저장', '삭제', '승인']) expect(decide(policyOf('low'), action({ what }), NOW, []), what).toEqual({ allow: false, reason: 'off' });
    expect(decide(policyOf('low'), action({ what: 'a.png → blog.naver.com', upload: true }), NOW, [])).toEqual({ allow: false, reason: 'off' });
  });

  it('at the middle level lets approving and uploads through, and asks before sending or deleting', () => {
    expect(decide(policyOf('mid'), action({ what: '승인' }), NOW, [])).toEqual({ allow: true, level: 'mid', category: 'save' });
    expect(decide(policyOf('mid'), action({ what: 'a.png → blog.naver.com', upload: true, sensitive: true }), NOW, [])).toEqual({ allow: true, level: 'mid', category: 'upload' });
    expect(decide(policyOf('mid'), action({ what: '전송' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('mid'), action({ what: '삭제' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it('at the highest level lets sending and deleting through on any site', () => {
    expect(decide(policyOf('high'), action(), NOW, [])).toEqual({ allow: true, level: 'high', category: 'send' });
    expect(decide(policyOf('high'), action({ url: 'https://mail.example.org/compose', what: 'Send' }), NOW, [])).toMatchObject({ allow: true, category: 'send' });
    expect(decide(policyOf('high'), action({ url: 'http://localhost:3000/', what: '삭제' }), NOW, [])).toMatchObject({ allow: true, category: 'delete' });
  });

  it('asks for paying, accounts and what it cannot sort, even at the highest level', () => {
    expect(decide(policyOf('high'), action({ what: '결제하기' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('high'), action({ what: '저장 후 결제' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('high'), action({ what: 'Send money' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('high'), action({ what: '회원 탈퇴' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('high'), action({ what: '본인 인증 요청' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it("judges by everything that made the press risky, not by the button's name alone", () => {
    // <button data-testid="confirm-delete">Confirm</button>: the name says save, the test id says delete.
    expect(decide(policyOf('mid'), action({ what: 'Confirm', context: 'confirm-delete' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
    expect(decide(policyOf('high'), action({ what: 'Confirm', context: 'confirm-delete' }), NOW, [])).toMatchObject({ allow: true, category: 'delete' });
    // <form action="/cart/checkout"><button>Submit</button></form>, submitted with Enter.
    expect(decide(policyOf('high'), action({ what: 'Submit (Enter)', context: 'Submit · order-form · /cart/checkout' }), NOW, [])).toEqual({ allow: false, reason: 'kind' });
  });

  it("does not read a file's name as a button's", () => {
    expect(decide(policyOf('mid'), action({ what: 'payment-receipt.pdf → blog.naver.com', upload: true }), NOW, [])).toMatchObject({ allow: true, category: 'upload' });
  });

  it('always asks when a password or payment field is involved', () => {
    expect(decide(policyOf('high'), action({ sensitive: true }), NOW, [])).toEqual({ allow: false, reason: 'sensitive' });
  });

  it('stops when too much was let through within a minute, whatever the buttons were called', () => {
    expect(decide(policyOf('high'), action(), NOW, [], TOTAL_BURST_LIMIT - 1)).toMatchObject({ allow: true });
    expect(decide(policyOf('high'), action(), NOW, [], TOTAL_BURST_LIMIT)).toEqual({ allow: false, reason: 'burst' });
  });

  it('stops when the same button was let through ten times within a minute', () => {
    const times = (n: number, ago: number) => Array.from({ length: n }, (_, i) => NOW - ago - i);
    expect(decide(policyOf('high'), action(), NOW, times(BURST_LIMIT - 1, 1000))).toMatchObject({ allow: true });
    expect(decide(policyOf('high'), action(), NOW, times(BURST_LIMIT, 1000))).toEqual({ allow: false, reason: 'burst' });
    // Older presses do not count.
    expect(decide(policyOf('high'), action(), NOW, times(BURST_LIMIT, BURST_WINDOW_MS + 1))).toMatchObject({ allow: true });
    expect(BURST_LIMIT).toBe(10);
    expect(BURST_WINDOW_MS).toBe(60_000);
  });
});

describe('ruleLabel and kindName', () => {
  it('names the level and the kind, for the agent', () => {
    expect(ruleLabel('high', 'send')).toBe('high autonomy · publish/send');
    expect(ruleLabel('mid', 'upload')).toBe('medium autonomy · file upload');
  });

  it('names each kind of action', () => {
    expect(['save', 'send', 'delete', 'upload', 'pay', 'account', 'other'].map((k) => kindName(k as never))).toEqual(['승인·적용', '발행·전송', '삭제', '파일 올리기', '결제·구매', '계정·본인인증', '그 밖']);
  });
});
