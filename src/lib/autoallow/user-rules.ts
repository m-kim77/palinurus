/**
 * The user's own rules for single buttons: on this site, a button whose name contains this text is
 * run right away, asked about first, or always refused. Judgement and validation only; the side
 * panel stores them (store.ts) and only the user writes them, on the Permissions screen or from the
 * approval card.
 */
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
}

export const MIN_RULE_TEXT = 2;
export const MAX_RULE_TEXT = 200;
export const MAX_RULES = 200;

const INVISIBLE = /[​-‍⁠﻿]/g;
const HOST_LABELS = /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{1,63}$/;

/** Text as rules compare it: full-width letters and characters that do not show cannot hide a word. */
export function foldText(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE, '').toLowerCase();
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
    return HOST_LABELS.test(domain) ? `*.${domain}` : '';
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
  return { id, site, text, effect: r.effect as RuleEffect };
}

const sameRule = (a: UserRule, b: UserRule): boolean => a.site === b.site && a.effect === b.effect && foldText(a.text) === foldText(b.text);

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
  const domain = site.slice(2);
  const host = u.hostname.toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}

/** Whether the rule is about this button on this page. */
export function ruleMatches(rule: UserRule, url: string | undefined, what: string): boolean {
  return siteMatches(rule.site, url) && foldText(what).includes(foldText(rule.text));
}

export function matchingRules(rules: readonly UserRule[], url: string | undefined, what: string): UserRule[] {
  return rules.filter((r) => ruleMatches(r, url, what));
}

/** The rule "Don't ask again for this button on this site" makes, or null when the site or name cannot make one. */
export function ruleFromCard(site: string | undefined, what: string): UserRule | null {
  return validRule({ site: site ?? '', text: what, effect: 'allow' });
}

/** What a rule does, in the user's language. */
export function effectName(effect: RuleEffect): string {
  if (effect === 'allow') return t('바로 실행', 'Run right away');
  if (effect === 'ask') return t('확인 후 실행', 'Ask first');
  return t('항상 거절', 'Always refuse');
}

/** "site · "text" · effect", as lists and reviews show a rule. */
export function ruleSummary(rule: Pick<UserRule, 'site' | 'text' | 'effect'>): string {
  return `${rule.site} · "${rule.text}" · ${effectName(rule.effect)}`;
}
