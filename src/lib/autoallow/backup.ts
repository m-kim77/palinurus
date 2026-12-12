/**
 * The permission level, the custom set and the user's rules in a settings backup. A file never
 * changes them silently: every difference is listed for review as a security change, and only
 * "Apply all changes" writes them.
 */
import { t } from '../i18n';
import type { BackupSecurityChange } from '../settings-backup';
import { AUTONOMY_KEY, KINDS_KEY, loadAutonomy, loadCustomKinds } from './store';
import { RULES_KEY, loadRules } from './rule-store';
import { isAutonomy, kindName, kindsOf, levelText, type AllowKind, type Autonomy } from './rules';
import { foldText, ruleSummary, validRules, type UserRule } from './user-rules';

export interface PermissionsBackup {
  level: Autonomy;
  /** The custom set; empty for a named level. */
  kinds: readonly AllowKind[];
  rules: readonly UserRule[];
}

/** The permissions part of a backup file, or undefined when it has none that can be read. */
export function validPermissionsBackup(raw: unknown): PermissionsBackup | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (!isAutonomy(r.level)) return undefined;
  const kinds = r.level === 'custom' && Array.isArray(r.kinds) ? kindsOf('custom', r.kinds) : [];
  return { level: r.level, kinds, rules: validRules(r.rules) };
}

export async function loadPermissionsBackup(): Promise<PermissionsBackup> {
  const [level, custom, rules] = await Promise.all([loadAutonomy(), loadCustomKinds(), loadRules()]);
  return { level, kinds: level === 'custom' ? custom : [], rules };
}

/** Writes what a reviewed backup brings. Rules from the file replace the stored ones. */
export async function applyPermissionsBackup(p: PermissionsBackup): Promise<void> {
  await chrome.storage.local.set({ [AUTONOMY_KEY]: p.level, [RULES_KEY]: validRules(p.rules), ...(p.level === 'custom' ? { [KINDS_KEY]: [...p.kinds] } : {}) });
  if (p.level !== 'custom') await chrome.storage.local.remove(KINDS_KEY);
}

const levelLabel = (p: PermissionsBackup): string => (p.level === 'custom' ? `${levelText('custom').name} (${p.kinds.map(kindName).join(', ') || t('없음', 'nothing')})` : levelText(p.level).name);

const ruleKey = (r: UserRule): string => `${r.site}|${foldText(r.text)}|${r.effect}`;

function ruleChanges(current: readonly UserRule[], incoming: readonly UserRule[]): BackupSecurityChange[] {
  const had = new Set(current.map(ruleKey));
  const will = new Set(incoming.map(ruleKey));
  const added = incoming.filter((r) => !had.has(ruleKey(r))).map((r) => ({ kind: 'allowRules' as const, summary: t(`새 버튼 규칙: ${ruleSummary(r)}`, `New button rule: ${ruleSummary(r)}`) }));
  const removed = current.filter((r) => !will.has(ruleKey(r))).map((r) => ({ kind: 'allowRules' as const, summary: t(`버튼 규칙 삭제: ${ruleSummary(r)}`, `Button rule removed: ${ruleSummary(r)}`) }));
  return [...added, ...removed];
}

/** Every way the file's permissions differ from the current ones, for the user to review. */
export function reviewPermissions(current: PermissionsBackup, incoming: PermissionsBackup | undefined): BackupSecurityChange[] {
  if (!incoming) return [];
  const before = levelLabel(current);
  const after = levelLabel(incoming);
  const level: BackupSecurityChange[] = before === after ? [] : [{ kind: 'autonomy', summary: t(`권한 단계: ${before} → ${after}`, `Permission level: ${before} → ${after}`) }];
  return [...level, ...ruleChanges(current.rules, incoming.rules)];
}
