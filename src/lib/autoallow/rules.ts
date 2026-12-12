/**
 * How much the AI may do without asking: a level the user picks in Settings for every site at once,
 * or a set of kinds they chose by hand, plus their own rules for single buttons (user-rules.ts).
 * Everything here is judgement only, with no storage and no clock of its own. Whatever the level or
 * the rules, forms with a password or payment field and resends that can change data are asked
 * about; running JavaScript and uploads never come here as a button press.
 */
import { t } from '../i18n';
import { matchingRules, stripHidden, type UserRule } from './user-rules';

/** The kinds of action a level, or the user's own set, may let through without asking. */
export type AllowKind = 'save' | 'upload' | 'send' | 'delete' | 'pay' | 'account';
/** What pressing a button does. 'other' (a risky press that fits no list) is asked about at every level. */
export type ActionCategory = AllowKind | 'other';

/** In order of weight, as the settings screen shows them. */
export const ALLOW_KINDS: readonly AllowKind[] = ['save', 'upload', 'send', 'delete', 'pay', 'account'];
export const SHOWN_KINDS = ALLOW_KINDS;

export function isAllowKind(value: unknown): value is AllowKind {
  return typeof value === 'string' && (ALLOW_KINDS as readonly string[]).includes(value);
}

/** low: ask before every risky action … full: run every kind but uploads right away. */
export type NamedLevel = 'low' | 'mid' | 'high' | 'full';
/** A named level, or 'custom': the kinds the user moved by hand on the screen. */
export type Autonomy = NamedLevel | 'custom';
export const NAMED_LEVELS: readonly NamedLevel[] = ['low', 'mid', 'high', 'full'];
export const AUTONOMY_LEVELS: readonly Autonomy[] = [...NAMED_LEVELS, 'custom'];
export const DEFAULT_AUTONOMY: Autonomy = 'low';

/** What each named level lets through without asking. Uploads stay asked at "Don't ask": they go only by the level that names them, or the user's own set. */
export const LEVEL_KINDS: Record<NamedLevel, readonly AllowKind[]> = {
  low: [],
  mid: ['save', 'upload'],
  high: ['save', 'send', 'delete', 'upload'],
  full: ['save', 'send', 'delete', 'pay', 'account'],
};

export function isAutonomy(value: unknown): value is Autonomy {
  return typeof value === 'string' && (AUTONOMY_LEVELS as readonly string[]).includes(value);
}

/** The kinds a level lets through: a named level's own, or for 'custom' the valid kinds of the user's set, each once. */
export function kindsOf(level: Autonomy, custom: readonly unknown[] | undefined): readonly AllowKind[] {
  if (level !== 'custom') return LEVEL_KINDS[level] ?? [];
  const chosen = new Set((custom ?? []).filter(isAllowKind));
  return ALLOW_KINDS.filter((k) => chosen.has(k));
}

/** Everything a decision reads: the level, the kinds it lets through, and the user's rules. */
export interface Policy {
  level: Autonomy;
  kinds: readonly AllowKind[];
  rules: readonly UserRule[];
}

export function policyOf(level: Autonomy, custom?: readonly unknown[], rules: readonly UserRule[] = []): Policy {
  return { level, kinds: kindsOf(level, custom), rules };
}

/** The same button let through this many times within the window switches auto-allow back to asking. */
export const BURST_LIMIT = 10;
export const BURST_WINDOW_MS = 60_000;
/** Everything let through within the window, whatever the button: a page that renames its button each time is stopped here. */
export const TOTAL_BURST_LIMIT = 30;

// The order is the judgement: a name with two meanings is the weightier one.
const PAY =
  /결제|결재|구매|주문|지불|송금|이체|출금|환불|구독|충전|후원|청구|카드|포인트|캐시|선물|코인|pay(?![a-z])|paypal|payout|payment|purchase|buy\b|order|check\s*out|transfer|refund|subscri|donat|money|funds?\b|crypto|coin|bitcoin|wire\b|withdraw|gift|tip\b|billing|invoice|top.?up|\bcards?\b|[$€£¥₩]/i;
/** Accounts, memberships and identity: their own kind, never taken for "delete". */
const ACCOUNT = /탈퇴|해지|인증|로그아웃|계정|회원|프로필|account|member|profile|workspace|organi[sz]ation|deactivate|cancel|verif|log\s*out|sign\s*out/i;
const DELETE = /삭제|지우기|제거|휴지통|delete|remove|erase|destroy|wipe|trash/i;
const SEND = /전송|보내기|발송|발행|게시|공개|등록|공유|send\b|publish|post\b|submit|share/i;
const SAVE = /저장|적용|승인|확인|수정|save|apply|approve|confirm|update/i;

/** What pressing a button does, as far as its name (and whatever else marked it as risky) says. */
export function categoryOf(what: string): ActionCategory {
  // Full-width letters and characters that do not show must not hide a word.
  const text = stripHidden(what);
  if (PAY.test(text)) return 'pay';
  if (ACCOUNT.test(text)) return 'account';
  if (DELETE.test(text)) return 'delete';
  if (SEND.test(text)) return 'send';
  if (SAVE.test(text)) return 'save';
  return 'other';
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
  /** A recorded request sent again with a method that can change data. */
  request?: boolean;
}

/** Why the answer is not "go ahead". Every one means: ask the user, except 'rule-refuse', which means: do not do it. */
export type RefusedReason = 'off' | 'kind' | 'sensitive' | 'always' | 'burst' | 'rule-ask' | 'rule-refuse';

export type Decision = { allow: true; level: Autonomy; category: ActionCategory; rule?: UserRule } | { allow: false; reason: RefusedReason; rule?: UserRule };

const firstWith = (rules: readonly UserRule[], effect: UserRule['effect']): UserRule | undefined => rules.find((r) => r.effect === effect);

/** How heavy a kind of press is, for "a rule cannot let through more than it names". */
const WEIGHT: Record<ActionCategory, number> = { other: 0, save: 1, upload: 1, send: 2, delete: 3, account: 4, pay: 5 };

/** A run-right-away rule that covers this press: one whose own text names a kind at least as heavy, so "OK" never lets "OK, pay $900" through. */
const allowRuleFor = (rules: readonly UserRule[], category: ActionCategory): UserRule | undefined =>
  rules.find((r) => r.effect === 'allow' && WEIGHT[category] <= WEIGHT[categoryOf(r.text)]);

const burstReached = (now: number, recent: readonly number[], recentTotal: number): boolean =>
  recentTotal >= TOTAL_BURST_LIMIT || recent.filter((at) => now - at < BURST_WINDOW_MS).length >= BURST_LIMIT;

/**
 * Whether this action goes ahead without asking. `recent` holds the times this same button was
 * let through lately, `recentTotal` how many presses of any button were within the window.
 * The order: "always refuse" rules; what is asked at every level (data-changing resends, password
 * and card forms); "ask first" rules; "run right away" rules; the level's kinds. Uploads are judged
 * by the level only: rules are about buttons. The burst limits apply to every yes.
 */
export function decide(policy: Policy, action: AllowAction, now: number, recent: readonly number[], recentTotal = 0): Decision {
  const category = action.upload ? 'upload' : categoryOf(`${action.what} ${action.context ?? ''}`);
  const rules = action.upload ? [] : matchingRules(policy.rules, action.url, action.what);
  const refuse = firstWith(rules, 'refuse');
  if (refuse) return { allow: false, reason: 'rule-refuse', rule: refuse };
  if (action.request) return { allow: false, reason: 'always' };
  if (action.sensitive && !action.upload) return { allow: false, reason: 'sensitive' };
  const ask = firstWith(rules, 'ask');
  if (ask) return { allow: false, reason: 'rule-ask', rule: ask };
  const allowRule = allowRuleFor(rules, category);
  if (!allowRule) {
    if (!policy.kinds.length) return { allow: false, reason: 'off' };
    if (category === 'other' || !policy.kinds.includes(category)) return { allow: false, reason: 'kind' };
  }
  if (burstReached(now, recent, recentTotal)) return { allow: false, reason: 'burst' };
  return allowRule ? { allow: true, level: policy.level, category, rule: allowRule } : { allow: true, level: policy.level, category };
}

const KIND_WORDS: Record<ActionCategory, string> = {
  save: 'save/apply',
  send: 'publish/send',
  delete: 'delete',
  upload: 'file upload',
  pay: 'pay/buy',
  account: 'account/identity',
  other: 'other',
};
const LEVEL_WORDS: Record<Autonomy, string> = { low: 'low autonomy', mid: 'medium autonomy', high: 'high autonomy', full: "don't ask", custom: 'custom' };

/** "high autonomy · publish/send": what let an action through, for the agent's tool result. */
export function ruleLabel(level: Autonomy, category: ActionCategory): string {
  return `${LEVEL_WORDS[level] ?? level} · ${KIND_WORDS[category]}`;
}

/** A level's name and one sentence on what it does, in the user's language. */
export function levelText(level: Autonomy): { name: string; desc: string } {
  if (level === 'custom')
    return {
      name: t('직접 설정', 'Custom'),
      desc: t('아래에서 고른 종류만 바로 실행하고 나머지는 확인 후 실행합니다.', 'Runs the kinds chosen below right away and asks before the rest.'),
    };
  if (level === 'full')
    return {
      name: t('묻지 않기', "Don't ask"),
      desc: t(
        '결제·구매와 계정·본인인증까지 바로 실행합니다. 비밀번호·카드 양식, JavaScript 실행, 파일 올리기, 데이터를 바꾸는 Recon 재전송은 그래도 묻습니다.',
        'Runs everything right away, payments and accounts included. Password and card forms, running JavaScript, file uploads and recon resends that change data are still asked.',
      ),
    };
  if (level === 'high')
    return {
      name: t('결제·계정만 묻기', 'Ask only for payments and accounts'),
      desc: t('승인, 파일 올리기, 보내기, 삭제는 바로 실행합니다. 결제·구매, 계정·본인인증, 비밀번호 양식은 묻습니다.', 'Approves, uploads, sends and deletes right away. Payments, accounts and identity, and password forms are asked.'),
    };
  if (level === 'mid')
    return {
      name: t('되돌리기 힘든 것만 묻기', 'Ask only for what is hard to undo'),
      desc: t('승인과 파일 올리기는 바로 실행하고, 보내기·삭제·결제·계정은 묻습니다.', 'Approves and uploads right away; asks before sending, deleting, paying or account changes.'),
    };
  return {
    name: t('매번 묻기', 'Ask every time'),
    desc: t('위험한 버튼과 파일 올리기는 누르기 전에 모두 묻습니다.', 'Asks before every risky button and every file upload.'),
  };
}

/** The kind of action, in the user's language. */
export function kindName(category: ActionCategory): string {
  if (category === 'save') return t('승인·적용', 'Approve / apply');
  if (category === 'send') return t('발행·전송', 'Publish / send');
  if (category === 'delete') return t('삭제', 'Delete');
  if (category === 'upload') return t('파일 올리기', 'File upload');
  if (category === 'pay') return t('결제·구매', 'Pay / buy');
  if (category === 'account') return t('계정·본인인증', 'Account / identity');
  return t('그 밖', 'Other');
}
