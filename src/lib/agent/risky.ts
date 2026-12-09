/**
 * Actions worth a human "yes" before the model performs them: paying, buying,
 * deleting, sending, leaving an account, requesting identity verification (which
 * sends a push to the user's phone). Matched on the control's visible name
 * (and its test id), so it is a safety net, not a complete list.
 */
const RISKY =
  /결제|구매|주문\s*(완료|하기)|지불|송금|이체|삭제|지우기|탈퇴|전송|보내기|발송|구독|해지|환불|승인|인증\s*요청|본인\s*인증|pay\b|payment|purchase|buy\b|buy now|place (the )?order|checkout|confirm order|delete|remove|erase|destroy|send\b|submit order|transfer|unsubscribe|subscribe|cancel (my )?(account|subscription|order)|deactivate|refund|approve|wipe/i;
const SAFE = /삭제 취소|undo|취소하기$|cancel$|닫기|close|검색|search|필터|filter|정렬|sort|^remove filter|remove from cart|장바구니에서/i;

/** True when a button/link with this name (or test id) should be confirmed by the user first. */
export function isRiskyLabel(name: string, hint?: string): boolean {
  const text = `${name ?? ''} ${hint ?? ''}`.trim();
  if (!text) return false;
  if (SAFE.test(text)) return false;
  return RISKY.test(text);
}

/** Words in an address that read like an action, each as a whole word of the path or query. */
const RISKY_URL =
  /(?:^|[^a-z])(?:delete|remove|destroy|erase|wipe|logout|log-out|signout|sign-out|unsubscribe|deactivate|pay|purchase|buy|checkout|refund|transfer|send|approve|cancel)(?:[^a-z]|$)|삭제|결제|구매|탈퇴|해지|송금|환불|로그아웃/i;

/**
 * True when an address reads like deleting, paying, sending or leaving ("/account/delete",
 * "?action=remove", "/logout"): opening it may do the thing, with no button to ask about.
 * Like isRiskyLabel it is a safety net for runs nobody watches, not a complete list.
 */
export function isRiskyUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const raw = u.pathname + u.search;
  try {
    return RISKY_URL.test(decodeURIComponent(raw));
  } catch {
    return RISKY_URL.test(raw);
  }
}

/** "Folder/report.pdf → example.com": the file and the site that would receive it. */
export function uploadWhat(path: string, pageUrl?: string): string {
  let host = '';
  try {
    host = pageUrl ? new URL(pageUrl).host : '';
  } catch {
    /* not a URL */
  }
  return `${path || '?'} → ${host || '?'}`;
}
