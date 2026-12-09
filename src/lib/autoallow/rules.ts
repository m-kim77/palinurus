/**
 * Auto-allow: for a few hours, on the sites the user lists, the questions before a risky click
 * ("allow this?") are answered yes without the user, for the kinds of action they ticked.
 * Everything here is judgement only, with no storage and no clock of its own. Paying is never
 * a kind that can be ticked, and there is no rule without an end.
 */
import { t } from '../i18n';

/** The kinds of action a rule may cover. */
export type AllowKind = 'save' | 'send' | 'delete' | 'upload';
/** What pressing a button does. 'pay' and 'other' (accounts, identity, unknown) are always asked about. */
export type ActionCategory = AllowKind | 'pay' | 'other';

export const ALLOW_KINDS: readonly AllowKind[] = ['save', 'send', 'delete', 'upload'];
/** Deleting and uploading files are off until the user ticks them. */
export const DEFAULT_KINDS: readonly AllowKind[] = ['save', 'send'];
export const DURATION_HOURS = [1, 4, 8, 12] as const;
export const DEFAULT_HOURS = 1;
/** The same button let through this many times within the window stops auto-allow. */
export const BURST_LIMIT = 10;
export const BURST_WINDOW_MS = 60_000;
/** Everything let through within the window, whatever the button: a page that renames its button each time is stopped here. */
export const TOTAL_BURST_LIMIT = 30;
/** A clock set back by more than this makes a rule look younger than it is: such a rule counts as over. */
const CLOCK_SKEW_MS = 60_000;

const HOUR_MS = 3_600_000;
const MAX_RULE_MS = Math.max(...DURATION_HOURS) * HOUR_MS;

export interface AutoAllowRule {
  /** Site entries as sitePattern writes them: "blog.naver.com", "*.tistory.com", "localhost:3000". */
  sites: string[];
  kinds: AllowKind[];
  startedAt: number;
  /** When the rule ends (epoch ms). There is no rule without one. */
  until: number;
}

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*(?::\\d{1,5})?$`);
/** Registry endings under which every name is someone else's site: a wildcard over one of these is not "a site". */
const REGISTRY_ENDINGS = new Set(['co.kr', 'or.kr', 'ne.kr', 'go.kr', 'ac.kr', 're.kr', 'pe.kr', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'com.cn', 'com.tw', 'com.hk', 'com.sg', 'co.in', 'com.br', 'co.nz', 'com.mx']);

function hostOfAddress(text: string): string {
  try {
    const u = new URL(text);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    return u.host;
  } catch {
    return '';
  }
}

/** One site entry in its stored form, or '' when it does not name a site: a host, optionally with a port, or "*." before a domain for its subdomains. */
export function sitePattern(entry: string): string {
  const text = entry.trim().toLowerCase();
  const host = /^[a-z][a-z0-9+.-]*:\/\//.test(text) ? hostOfAddress(text) : text;
  const wild = host.startsWith('*.');
  const name = wild ? host.slice(2) : host;
  if (!HOST_RE.test(name)) return '';
  const bare = name.split(':')[0];
  if (bare !== 'localhost' && !bare.includes('.')) return '';
  // "*.com" or "*.co.kr" would cover everybody's sites.
  if (wild && (bare.split('.').length < 2 || REGISTRY_ENDINGS.has(bare) || bare === 'localhost' || /^[\d.]+$/.test(bare))) return '';
  return wild ? `*.${name}` : name;
}

/** The site entries in a text (one per line, or separated by commas or spaces), and the entries that name no site. */
export function parseAllowSites(text: string): { sites: string[]; invalid: string[] } {
  const entries = text.split(/[\s,]+/).filter(Boolean);
  const sites = [...new Set(entries.map(sitePattern).filter(Boolean))];
  const invalid = [...new Set(entries.filter((e) => !sitePattern(e)))];
  return { sites, invalid };
}

const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3})$/;

/** The entry that covers this page, if one does. An exact host does not cover its subdomains; "*." covers subdomains only; a port is covered only when the entry names it, and plain http only with a named port or on this computer. */
export function matchSite(sites: readonly string[], url: string | undefined): string | undefined {
  let u: URL;
  try {
    u = new URL(url ?? '');
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const defaultPort = u.protocol === 'https:' ? '443' : '80';
  const port = u.port || defaultPort;
  return sites.find((entry) => {
    const wild = entry.startsWith('*.');
    const [name, entryPort] = (wild ? entry.slice(2) : entry).split(':');
    // Without a port only the default one, as in the site limit: a dev server on :8443 is another site.
    if ((entryPort ?? defaultPort) !== port) return false;
    // Plain http can be rewritten on the way: only where the entry names the port, or on this computer.
    if (!entryPort && u.protocol !== 'https:' && !LOCAL_HOST.test(name)) return false;
    return wild ? host.endsWith(`.${name}`) : host === name;
  });
}

// The order is the judgement: a name with two meanings is the weightier one.
const PAY =
  /결제|결재|구매|주문|지불|송금|이체|출금|환불|구독|충전|후원|청구|카드|포인트|캐시|선물|코인|pay(?![a-z])|paypal|payout|payment|purchase|buy\b|order|check\s*out|transfer|refund|subscri|donat|money|funds?\b|crypto|coin|bitcoin|wire\b|withdraw|gift|tip\b|billing|invoice|top.?up|\bcards?\b|[$€£¥₩]/i;
/** Accounts, memberships and identity: never a kind that can be ticked, even as "delete". */
const ACCOUNT = /탈퇴|해지|인증|로그아웃|계정|회원|프로필|account|member|profile|workspace|organi[sz]ation|deactivate|cancel|verif|log\s*out|sign\s*out/i;
const DELETE = /삭제|지우기|제거|휴지통|delete|remove|erase|destroy|wipe|trash/i;
const SEND = /전송|보내기|발송|발행|게시|공개|등록|공유|send\b|publish|post\b|submit|share/i;
const SAVE = /저장|적용|승인|확인|수정|save|apply|approve|confirm|update/i;
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF]/g;

/** What pressing a button does, as far as its name (and whatever else marked it as risky) says. */
export function categoryOf(what: string): ActionCategory {
  // Full-width letters and zero-width characters must not hide a word.
  const text = what.normalize('NFKC').replace(INVISIBLE, '');
  if (PAY.test(text)) return 'pay';
  if (ACCOUNT.test(text)) return 'other';
  if (DELETE.test(text)) return 'delete';
  if (SEND.test(text)) return 'send';
  if (SAVE.test(text)) return 'save';
  return 'other';
}

/** A rule for these sites and kinds that ends after `hours`; or why it cannot be made, in words for the user. */
export function newRule(sitesText: string, kinds: readonly AllowKind[], hours: number, now: number): { ok: true; rule: AutoAllowRule } | { ok: false; error: string } {
  const { sites, invalid } = parseAllowSites(sitesText);
  if (invalid.length) return { ok: false, error: t(`사이트로 읽을 수 없습니다: ${invalid.join(', ')}. 예: blog.naver.com, *.tistory.com`, `Not a site: ${invalid.join(', ')}. For example: blog.naver.com, *.tistory.com`) };
  if (!sites.length) return { ok: false, error: t('자동 허용할 사이트를 하나 이상 적으세요. 예: blog.naver.com', 'Write at least one site to auto-allow on, e.g. blog.naver.com') };
  const picked = ALLOW_KINDS.filter((k) => kinds.includes(k));
  if (!picked.length) return { ok: false, error: t('자동 허용할 동작 종류를 하나 이상 고르세요.', 'Tick at least one kind of action to auto-allow.') };
  if (!(DURATION_HOURS as readonly number[]).includes(hours)) return { ok: false, error: t('시간은 1·4·8·12시간 중에서 고르세요.', 'Choose 1, 4, 8 or 12 hours.') };
  return { ok: true, rule: { sites, kinds: picked, startedAt: now, until: now + hours * HOUR_MS } };
}

/** Whether this is a rule that could have been made here and whose time is not over. Anything else (a tampered or broken record) counts as no rule. */
export function ruleActive(rule: AutoAllowRule | undefined, now: number): rule is AutoAllowRule {
  if (!rule || !Array.isArray(rule.sites) || !Array.isArray(rule.kinds)) return false;
  if (!rule.sites.length || !rule.sites.every((s) => typeof s === 'string' && sitePattern(s) === s)) return false;
  if (!rule.kinds.length || !rule.kinds.every((k) => ALLOW_KINDS.includes(k))) return false;
  if (!Number.isFinite(rule.until) || !Number.isFinite(rule.startedAt)) return false;
  if (rule.until - rule.startedAt > MAX_RULE_MS || rule.until - now > MAX_RULE_MS) return false;
  if (now < rule.startedAt - CLOCK_SKEW_MS) return false;
  return now < rule.until;
}

export function remainingMs(rule: AutoAllowRule | undefined, now: number): number {
  return ruleActive(rule, now) ? rule.until - now : 0;
}

export interface AllowAction {
  /** The page the button is on. */
  url: string | undefined;
  /** The button's name, as the question to the user would show it; for an upload, the file and where it goes. */
  what: string;
  /** Whatever else marked the press as risky: the control's test id, the form's id and address. Judged with the name. */
  context?: string;
  /** A password or payment field is part of what would be submitted. */
  sensitive: boolean;
  /** A local file going to the page, not a button. */
  upload?: boolean;
}

export type Decision =
  | { allow: true; pattern: string; category: AllowKind; until: number }
  | { allow: false; reason: 'off' | 'expired' | 'site' | 'kind' | 'pay' | 'sensitive' | 'burst' };

/**
 * Whether the rule answers yes for this action. `recent` holds the times this same button was
 * auto-allowed lately, `recentTotal` how many presses of any button were within the window.
 * Every "no" here means: ask the user, as without a rule.
 */
export function decide(rule: AutoAllowRule | undefined, action: AllowAction, now: number, recent: readonly number[], recentTotal = 0): Decision {
  if (!rule) return { allow: false, reason: 'off' };
  if (!ruleActive(rule, now)) return { allow: false, reason: 'expired' };
  const pattern = matchSite(rule.sites, action.url);
  if (!pattern) return { allow: false, reason: 'site' };
  const category = action.upload ? 'upload' : categoryOf(`${action.what} ${action.context ?? ''}`);
  if (category === 'pay') return { allow: false, reason: 'pay' };
  if (category === 'other' || !rule.kinds.includes(category)) return { allow: false, reason: 'kind' };
  if (action.sensitive && !action.upload) return { allow: false, reason: 'sensitive' };
  if (recentTotal >= TOTAL_BURST_LIMIT || recent.filter((at) => now - at < BURST_WINDOW_MS).length >= BURST_LIMIT) return { allow: false, reason: 'burst' };
  return { allow: true, pattern, category, until: rule.until };
}

const KIND_WORDS: Record<ActionCategory, string> = { save: 'save/apply', send: 'publish/send', delete: 'delete', upload: 'file upload', pay: 'pay/buy', other: 'other' };

/** "*.tistory.com · publish/send · until 18:30": the rule that let an action through, for the record and for the agent's tool result. */
export function ruleLabel(pattern: string, category: ActionCategory, until: number): string {
  const end = new Date(until);
  const clock = `${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
  return `${pattern} · ${KIND_WORDS[category]} · until ${clock}`;
}

/** "3시간 12분", "12분", "45초": the time a rule has left, for the bar. */
export function remainingText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return t(`${seconds}초`, `${seconds} s`);
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return t(`${minutes}분`, `${minutes} min`);
  return rest ? t(`${hours}시간 ${rest}분`, `${hours} h ${rest} min`) : t(`${hours}시간`, `${hours} h`);
}

/** The kind of action, in the user's language. */
export function kindName(category: ActionCategory): string {
  if (category === 'save') return t('저장·적용', 'Save / apply');
  if (category === 'send') return t('발행·전송', 'Publish / send');
  if (category === 'delete') return t('삭제', 'Delete');
  if (category === 'upload') return t('파일 올리기', 'File upload');
  if (category === 'pay') return t('결제·구매', 'Pay / buy');
  return t('그 밖', 'Other');
}
