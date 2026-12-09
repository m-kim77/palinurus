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
