/**
 * How much the AI may do without asking: one of three levels the user picks in Settings, for every
 * site at once. Everything here is judgement only, with no storage and no clock of its own.
 * Paying and buying, accounts and identity, and forms with a password or payment field are asked
 * about at every level.
 */
import { t } from '../i18n';

/** The kinds of action a level may let through without asking. */
export type AllowKind = 'save' | 'send' | 'delete' | 'upload';
/** What pressing a button does. 'pay' and 'other' (accounts, identity, unknown) are always asked about. */
export type ActionCategory = AllowKind | 'pay' | 'other';

export const ALLOW_KINDS: readonly AllowKind[] = ['save', 'send', 'delete', 'upload'];

/** low: ask before every risky action. mid: ask only for what is hard to undo. high: ask only where it is needed. */
export type Autonomy = 'low' | 'mid' | 'high';
export const AUTONOMY_LEVELS: readonly Autonomy[] = ['low', 'mid', 'high'];
export const DEFAULT_AUTONOMY: Autonomy = 'low';

/** What each level lets through without asking. Paying is in none of them. */
export const LEVEL_KINDS: Record<Autonomy, readonly AllowKind[]> = {
  low: [],
  mid: ['save', 'upload'],
  high: ['save', 'send', 'delete', 'upload'],
};

export function isAutonomy(value: unknown): value is Autonomy {
  return typeof value === 'string' && (AUTONOMY_LEVELS as readonly string[]).includes(value);
}

/** The same button let through this many times within the window switches auto-allow back to asking. */
export const BURST_LIMIT = 10;
export const BURST_WINDOW_MS = 60_000;
/** Everything let through within the window, whatever the button: a page that renames its button each time is stopped here. */
export const TOTAL_BURST_LIMIT = 30;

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

export type Decision = { allow: true; level: Autonomy; category: AllowKind } | { allow: false; reason: 'off' | 'kind' | 'pay' | 'sensitive' | 'burst' };

/**
 * Whether the level answers yes for this action. `recent` holds the times this same button was
 * auto-allowed lately, `recentTotal` how many presses of any button were within the window.
 * Every "no" here means: ask the user.
 */
export function decide(level: Autonomy, action: AllowAction, now: number, recent: readonly number[], recentTotal = 0): Decision {
  const kinds = LEVEL_KINDS[level] ?? [];
  if (!kinds.length) return { allow: false, reason: 'off' };
  const category = action.upload ? 'upload' : categoryOf(`${action.what} ${action.context ?? ''}`);
  if (category === 'pay') return { allow: false, reason: 'pay' };
  if (category === 'other' || !kinds.includes(category)) return { allow: false, reason: 'kind' };
  if (action.sensitive && !action.upload) return { allow: false, reason: 'sensitive' };
  if (recentTotal >= TOTAL_BURST_LIMIT || recent.filter((at) => now - at < BURST_WINDOW_MS).length >= BURST_LIMIT) return { allow: false, reason: 'burst' };
  return { allow: true, level, category };
}

const KIND_WORDS: Record<ActionCategory, string> = { save: 'save/apply', send: 'publish/send', delete: 'delete', upload: 'file upload', pay: 'pay/buy', other: 'other' };
const LEVEL_WORDS: Record<Autonomy, string> = { low: 'low autonomy', mid: 'medium autonomy', high: 'high autonomy' };

/** "high autonomy · publish/send": what let an action through, for the agent's tool result. */
export function ruleLabel(level: Autonomy, category: ActionCategory): string {
  return `${LEVEL_WORDS[level]} · ${KIND_WORDS[category]}`;
}

/** The level's name under the slider, its title and what it means, in the user's language. */
export function levelText(level: Autonomy): { name: string; title: string; desc: string } {
  if (level === 'high')
    return {
      name: t('최고 자율성', 'High autonomy'),
      title: t('필요할 때만 허락 받기', 'Ask only when needed'),
      desc: t('보내기·삭제·승인·파일 올리기까지 알아서 하고, 결제처럼 꼭 필요한 일만 물어봐요.', 'Sends, deletes, approves and uploads files on its own, and asks only where it must, such as paying.'),
    };
  if (level === 'mid')
    return {
      name: t('중간 자율성', 'Medium autonomy'),
      title: t('되돌리기 힘든 일만 허락 받기', 'Ask only for what is hard to undo'),
      desc: t('승인·확인 버튼이나 파일 올리기 정도는 알아서 하고, 보내기·삭제·결제 같은 일은 먼저 허락을 받아요.', 'Presses approve and confirm buttons and uploads files on its own; asks before sending, deleting or paying.'),
    };
  return {
    name: t('최소 자율성', 'Low autonomy'),
    title: t('매번 허락 받기', 'Ask every time'),
    desc: t('결제·삭제·보내기·승인 버튼과 파일 올리기는 모두 누르기 전에 먼저 허락을 받아요.', 'Asks before every pay, delete, send or approve button and every file upload.'),
  };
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
