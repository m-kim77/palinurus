/**
 * The user's own rules for single buttons: on this site, a button whose name contains this text is
 * run right away, asked about first, or always refused. Judgement and validation only; the side
 * panel stores them (store.ts) and only the user writes them, on the Permissions screen or from the
 * approval card.
 */
import { isPublicSuffix, MULTI_TENANT_HOSTS } from '../browser/public-suffix';
import { t } from '../i18n';

export type RuleEffect = 'allow' | 'ask' | 'refuse';
export const RULE_EFFECTS: readonly RuleEffect[] = ['allow', 'ask', 'refuse'];

export interface UserRule {
  id: string;
  /** An exact http(s) origin, or `*.domain` for the domain and every subdomain. */
  site: string;
  /** What the button's name contains, matched without regard to case. */
  text: string;
  effect: RuleEffect;
  /** The whole name must be the text, not just contain it: rules made from the approval card, for that one button. */
  exact?: true;
}

export const MIN_RULE_TEXT = 2;
export const MAX_RULE_TEXT = 200;
export const MAX_RULES = 200;

/** Format and combining characters and the Hangul fillers: none of them shows, so none may split or hide a word. */
const HIDDEN = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0]/gu;
const CONTROL = /[\p{Cc}\p{Cf}]/gu;
/** What a press adds to the button's name in a question: the key, or the ref of what covers the point. */
const DECORATION = /\s*\((?:Enter|Space|covers \[\d+\])\)\s*$/;
const BARE_REF = /^\[\d+\]$/;
const HOST_LABELS = /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{1,63}$/;

/** Text without the characters that do not show, full-width letters made plain: what a word check reads. */
export function stripHidden(text: string): string {
  return text.normalize('NFKC').replace(HIDDEN, '');
}

/** Text as rules compare it: hidden characters gone, one space between words, without regard to case. */
export function foldText(text: string): string {
  return stripHidden(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The button's own name, without what the press added to it in the question. */
export function buttonName(what: string): string {
  return what.replace(DECORATION, '').trim();
}

function originOf(raw: string): string {
  if (!/^https?:\/\/[^/\s?#]+$/i.test(raw)) return '';
  try {
    const u = new URL(raw);
    if (u.username || u.password) return '';
    const host = u.hostname.toLowerCase();
    if (!(host.includes('.') || host === 'localhost' || host.startsWith('['))) return '';
    return u.origin.toLowerCase();
  } catch {
    return '';
  }
}

/** The site of a rule as stored: an exact origin, or `*.domain`; '' when it is neither. A bare host means https. */
export function normalizeRuleSite(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('*.')) {
    const domain = s.slice(2);
    // The last label must have a letter: "*.168.1.1" would be every address ending so.
    if (!HOST_LABELS.test(domain) || !/[a-z]/.test(domain.split('.').pop() ?? '')) return '';
    // "*.github.io" or "*.co.uk" would cover sites of other people.
    const shared = isPublicSuffix(domain) || MULTI_TENANT_HOSTS.some((h) => domain === h || domain.endsWith(`.${h}`));
    return shared ? '' : `*.${domain}`;
  }
  if (s.includes('*')) return '';
  if (/^https?:\/\//.test(s)) return originOf(s);
  if (s.includes(':') && !/^[^/:]+:\d+$/.test(s)) return '';
  return originOf(`https://${s}`);
}

const newId = (): string => globalThis.crypto?.randomUUID?.() ?? `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** A rule from storage, a backup file or the screen, or null when it is not one. */
export function validRule(raw: unknown): UserRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.site !== 'string' || typeof r.text !== 'string' || typeof r.effect !== 'string') return null;
  const site = normalizeRuleSite(r.site);
  const text = r.text.trim().slice(0, MAX_RULE_TEXT);
  if (!site || foldText(text).length < MIN_RULE_TEXT || !(RULE_EFFECTS as readonly string[]).includes(r.effect)) return null;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.slice(0, 64) : newId();
  return { id, site, text, effect: r.effect as RuleEffect, ...(r.exact === true ? { exact: true as const } : {}) };
}

const sameRule = (a: UserRule, b: UserRule): boolean => a.site === b.site && a.effect === b.effect && !!a.exact === !!b.exact && foldText(a.text) === foldText(b.text);

/** Every valid rule of a list, each once, at most MAX_RULES. */
export function validRules(raw: unknown): UserRule[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(validRule)
    .filter((r): r is UserRule => r !== null)
    .reduce<UserRule[]>((kept, r) => (kept.some((k) => sameRule(k, r) || k.id === r.id) ? kept : [...kept, r]), [])
    .slice(0, MAX_RULES);
}

function siteMatches(site: string, url: string | undefined): boolean {
  let u: URL;
  try {
    u = new URL(url ?? '');
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (!site.startsWith('*.')) return u.origin.toLowerCase() === site;
  // A wildcard covers secure pages on the usual port: a plain-http page can be changed on the way.
  if (u.protocol !== 'https:' || u.port !== '') return false;
  const domain = site.slice(2);
  const host = u.hostname.toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}

/** Whether the rule is about this button on this page. */
export function ruleMatches(rule: UserRule, url: string | undefined, what: string): boolean {
  if (!siteMatches(rule.site, url)) return false;
  const name = foldText(buttonName(what));
  const text = foldText(rule.text);
  return rule.exact ? name === text : name.includes(text);
}

export function matchingRules(rules: readonly UserRule[], url: string | undefined, what: string): UserRule[] {
  return rules.filter((r) => ruleMatches(r, url, what));
}

/** The rule "Don't ask again for this button on this site" makes, or null when the site or name cannot make one. */
export function ruleFromCard(site: string | undefined, what: string): UserRule | null {
  const name = buttonName(what);
  if (BARE_REF.test(name)) return null;
  return validRule({ site: site ?? '', text: name, effect: 'allow', exact: true });
}

/** What a rule does, in the user's language. */
export function effectName(effect: RuleEffect): string {
  if (effect === 'allow') return t('바로 실행', 'Run right away');
  if (effect === 'ask') return t('확인 후 실행', 'Ask first');
  return t('항상 거절', 'Always refuse');
}

/** "site · "text" · effect", as lists and reviews show a rule. */
export function ruleSummary(rule: Pick<UserRule, 'site' | 'text' | 'effect' | 'exact'>): string {
  return `${rule.site} · "${shownText(rule.text)}"${rule.exact ? ` (${t('이름 전체', 'whole name')})` : ''} · ${effectName(rule.effect)}`;
}

/** Rule text as the screen shows it: no control or direction characters that could reorder or hide what is shown. */
export function shownText(text: string): string {
  return text.replace(CONTROL, '').replace(/\s+/g, ' ').trim();
}
