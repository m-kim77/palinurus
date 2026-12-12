/**
 * Where the user's own button rules are kept: local storage, shared by every panel, written only by
 * the side panel (the Permissions screen and the approval card). There is no tool that writes them.
 */
import { t } from '../i18n';
import { MAX_RULES, MIN_RULE_TEXT, validRule, validRules, type UserRule } from './user-rules';

export const RULES_KEY = 'allowRules';
const RULES_LOCK = 'palinurus-allow-rules';

/** One panel at a time changes the rules, so a rule saved from the card and one from the screen at once are both kept. */
function withRulesLock<T>(job: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? (locks.request(RULES_LOCK, job) as Promise<T>) : job();
}

export async function loadRules(): Promise<UserRule[]> {
  return validRules((await chrome.storage.local.get(RULES_KEY))[RULES_KEY]);
}

export async function storeRules(rules: readonly UserRule[]): Promise<void> {
  await chrome.storage.local.set({ [RULES_KEY]: validRules(rules) });
}

export type SaveRuleResult = { ok: true; rule: UserRule } | { ok: false; error: string };

/** Adds a rule, or replaces the one with the same id. A rule that is not valid is not saved, and the answer says why. */
export async function saveRule(raw: Partial<UserRule>): Promise<SaveRuleResult> {
  const rule = validRule(raw);
  if (!rule)
    return {
      ok: false,
      error: t(
        `사이트(주소 또는 *.도메인)와 ${MIN_RULE_TEXT}글자 이상의 버튼 이름을 적어 주세요.`,
        `Enter a site (an address or *.domain) and at least ${MIN_RULE_TEXT} characters of the button's name.`,
      ),
    };
  return withRulesLock(async (): Promise<SaveRuleResult> => {
    const rules = await loadRules();
    const exists = rules.some((r) => r.id === rule.id);
    if (!exists && rules.length >= MAX_RULES) return { ok: false, error: t(`규칙은 ${MAX_RULES}개까지 둘 수 있습니다.`, `At most ${MAX_RULES} rules.`) };
    await storeRules(exists ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule]);
    return { ok: true, rule };
  });
}

export async function removeRule(id: string): Promise<void> {
  await withRulesLock(async () => storeRules((await loadRules()).filter((r) => r.id !== id)));
}

/** Calls back whenever the rules change (this panel or another); returns how to stop. */
export function onRulesChange(listener: () => void): () => void {
  const onChanged = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && RULES_KEY in changes) listener();
  };
  chrome.storage.onChanged.addListener(onChanged);
  return () => chrome.storage.onChanged.removeListener(onChanged);
}
