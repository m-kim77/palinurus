import { describe, expect, it } from 'vitest';
import { isRiskyLabel, isRiskyUrl } from '../../src/lib/agent/risky';

describe('isRiskyLabel', () => {
  it('flags paying, buying, deleting, sending and leaving', () => {
    for (const s of ['결제하기', '지금 구매', '주문 완료', '삭제', '회원 탈퇴', '메시지 전송', 'Pay now', 'Buy', 'Place order', 'Checkout', 'Delete account', 'Send', 'Unsubscribe', 'Transfer funds', '', 'cancel subscription'])
      expect(isRiskyLabel(s), s).toBe(s !== '');
    expect(isRiskyLabel('1', 'delete-item-btn')).toBe(true);
  });
  it('leaves everyday controls alone', () => {
    for (const s of ['검색', '로그인', 'Log in', 'Next', '장바구니에 담기', 'Add to cart', 'Remove from cart', 'Save draft', '필터 적용', 'Close', 'Cancel', 'Sort by price', 'Undo delete'])
      expect(isRiskyLabel(s), s).toBe(false);
  });
});

describe('isRiskyLabel: a safe word does not excuse the rest of the label (A5)', () => {
  it('flags a risky label that also holds a safe word', () => {
    for (const s of ['Close account', 'Delete search history', 'Close and delete', '검색 기록 삭제', 'Cancel · Send message', 'Clear filter and delete all'])
      expect(isRiskyLabel(s), s).toBe(true);
  });
  it('flags selling, withdrawing, posting and submitting', () => {
    for (const s of ['Sell', 'Sell all', 'Withdraw', 'Withdraw funds', 'Post', 'Post reply', '등록', '글 등록', '제출', '제출하기', '출금', '게시', 'Publish'])
      expect(isRiskyLabel(s), s).toBe(true);
  });
  it('still leaves the safe phrases themselves alone', () => {
    for (const s of ['Undo delete', '삭제 취소', 'Remove filter', 'Remove from cart', '장바구니에서 삭제', 'Close', 'Search', 'Postal code', 'Poster', 'Cancel', 'Upsell banner'])
      expect(isRiskyLabel(s), s).toBe(false);
  });
});

describe('isRiskyUrl', () => {
  it('flags an address that reads like deleting, paying, sending or leaving', () => {
    for (const u of ['https://a.test/account/delete?confirm=1', 'https://a.test/logout', 'https://a.test/orders/7/cancel', 'https://a.test/api?action=remove&id=3', 'https://a.test/pay', 'https://a.test/%EC%82%AD%EC%A0%9C/3', 'https://a.test/unsubscribe/abc'])
      expect(isRiskyUrl(u), u).toBe(true);
  });
  it('leaves ordinary pages alone, also when a word only contains one', () => {
    for (const u of ['https://a.test/products/12', 'https://a.test/display/paypal-guide', 'https://a.test/search?q=payment+terms+sender', 'https://a.test/removed-items', 'not a url'])
      expect(isRiskyUrl(u), u).toBe(false);
  });
});
