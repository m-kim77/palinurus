/**
 * "Hide from the AI": values the user lists in Settings (password, phone number, address, ...)
 * are replaced before any text reaches a model, by "[label]" or by "***".
 * The list lives in chrome.storage.local under its own key and is never part of a settings backup.
 */
import { t } from '../i18n';
import { expandSecretVariants, MIN_SECRET_LENGTH } from '../vault/store';
import { personalMaskVariants } from '../vault/personal';
import { setUserMaskTable, userMaskPlaceholders } from './user-registry';

export const USER_MASK_KEY = 'userMaskRules';
export const MAX_USER_MASK_RULES = 50;
export const MAX_USER_MASK_LABEL = 20;
export const USER_MASK_KINDS = ['password', 'phone', 'email', 'address', 'text'] as const;
export type UserMaskKind = (typeof USER_MASK_KINDS)[number];

export interface UserMaskRule {
  id: string;
  kind: UserMaskKind;
  value: string;
  label: string;
}

export const USER_MASKS_UNAVAILABLE = 'The list of values to hide from the AI (Settings → Hide from the AI) could not be read, so nothing is sent to the model. Reload the side panel and try again.';

export const replacementOf = (rule: Pick<UserMaskRule, 'label'>): string => (rule.label ? `[${rule.label}]` : '***');

const BAD_LABEL = /[[\]\r\n]/;
const isKind = (k: unknown): k is UserMaskKind => (USER_MASK_KINDS as readonly unknown[]).includes(k);

/** Why a label cannot be used, if it cannot. */
function labelProblem(label: string): string | undefined {
  if (BAD_LABEL.test(label)) return t('이름에는 [ ] 와 줄바꿈을 쓸 수 없습니다.', 'The label cannot contain [ ], or line breaks.');
  if (label.length > MAX_USER_MASK_LABEL) return t(`이름은 ${MAX_USER_MASK_LABEL}자까지입니다.`, `The label can have at most ${MAX_USER_MASK_LABEL} characters.`);
  return undefined;
}

export type RuleCheck = { ok: true; rule: Pick<UserMaskRule, 'kind' | 'value' | 'label'> } | { ok: false; error: string };

/** Checks a rule the user is adding (or editing, with its own id) against the current list. */
export function validateUserMaskRule(input: Pick<UserMaskRule, 'kind' | 'value' | 'label'>, existing: readonly UserMaskRule[], editingId?: string): RuleCheck {
  const value = input.value.trim();
  const label = input.label.trim();
  const others = existing.filter((r) => r.id !== editingId);
  if (value.length < MIN_SECRET_LENGTH) return { ok: false, error: t(`값은 ${MIN_SECRET_LENGTH}자 이상이어야 합니다.`, `The value needs at least ${MIN_SECRET_LENGTH} characters.`) };
  if (others.some((r) => r.value === value)) return { ok: false, error: t('이미 등록된 값입니다.', 'This value is already in the list.') };
  if (!editingId && existing.length >= MAX_USER_MASK_RULES) return { ok: false, error: t(`최대 ${MAX_USER_MASK_RULES}개까지 등록할 수 있습니다.`, `You can list at most ${MAX_USER_MASK_RULES} values.`) };
  const problem = labelProblem(label);
  if (problem) return { ok: false, error: problem };
  return { ok: true, rule: { kind: input.kind, value, label } };
}

function parseRule(raw: unknown): UserMaskRule | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id || !isKind(r.kind) || typeof r.value !== 'string' || typeof r.label !== 'string') return undefined;
  const checked = validateUserMaskRule({ kind: r.kind, value: r.value, label: r.label }, []);
  return checked.ok ? { id: r.id, ...checked.rule } : undefined;
}

/** Storage is not trusted: malformed entries are dropped, duplicates and the 51st rule too. */
export function parseUserMaskRules(raw: unknown): UserMaskRule[] {
  if (!Array.isArray(raw)) return [];
  const out: UserMaskRule[] = [];
  for (const item of raw) {
    const rule = parseRule(item);
    if (rule && !out.some((o) => o.value === rule.value) && out.length < MAX_USER_MASK_RULES) out.push(rule);
  }
  return out;
}

/** Every variant of every rule's value, mapped to that rule's replacement. */
export function buildUserMaskMap(rules: readonly UserMaskRule[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const rule of rules) {
    const base = rule.kind === 'phone' || rule.kind === 'email' ? personalMaskVariants({ value: rule.value, type: rule.kind }) : new Set([rule.value]);
    const replacement = replacementOf(rule);
    for (const variant of expandSecretVariants(base)) if (!map.has(variant)) map.set(variant, replacement);
  }
  return map;
}

let pending: Promise<boolean> | undefined;
let subscribed = false;

async function readAndApply(): Promise<boolean> {
  try {
    const area = typeof chrome === 'undefined' ? undefined : chrome.storage?.local;
    const raw = area ? (await area.get(USER_MASK_KEY))?.[USER_MASK_KEY] : undefined;
    const rules = parseUserMaskRules(raw);
    setUserMaskTable({ replacements: buildUserMaskMap(rules), placeholders: [...new Set(rules.filter((r) => r.label).map(replacementOf))] });
    return true;
  } catch (e) {
    console.error('Could not read the values to hide from the AI', e);
    return false;
  }
}

function subscribe(): void {
  if (subscribed) return;
  const events = typeof chrome === 'undefined' ? undefined : chrome.storage?.onChanged;
  if (!events) return;
  subscribed = true;
  // The new promise is set before anything can ask, so a call in flight waits for the fresh list.
  events.addListener((changes, area) => {
    if (area === 'local' && USER_MASK_KEY in changes) pending = readAndApply();
  });
}

/** Reads the list into the registry (and keeps it current). False: it could not be read. */
export function loadUserMaskRules(): Promise<boolean> {
  subscribe();
  pending = readAndApply();
  return pending;
}

/** Resolves once the list is loaded; false means model-bound output must be refused. */
export const userMasksReady = (): Promise<boolean> => pending ?? loadUserMaskRules();

/** Saves the list; the registry follows through the storage change. */
export async function saveUserMaskRules(rules: readonly UserMaskRule[]): Promise<void> {
  await chrome.storage.local.set({ [USER_MASK_KEY]: rules });
  await loadUserMaskRules();
}

export async function readUserMaskRules(): Promise<UserMaskRule[]> {
  return parseUserMaskRules((await chrome.storage.local.get(USER_MASK_KEY))[USER_MASK_KEY]);
}

/** Why text the AI wants to type is refused: it holds the stand-in of a value hidden from it. */
export function placeholderRefusal(text: string): string | undefined {
  if (!userMaskPlaceholders().some((p) => text.includes(p))) return undefined;
  return 'That text contains a placeholder (like [비밀번호]) for a value the user hides from you, so it is not the real value and was not typed. Ask the user to type it, or use a saved login (fill_saved).';
}
