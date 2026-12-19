// What the panel does with a CLI's folder protection (cli-sandbox §3, §6, §7; session-screen §6.3): the rights a start
// sends, the status a refused start reports, and the one-time confirmations that answer it. Pure.
import {
  MAX_RIGHTS_FOLDERS,
  REASON_FOLDERS_STALE,
  type FolderAccess,
  type ProtectionLevel,
  type ProtectionStatus,
  type SessionRights,
} from '../lib/native/protocol';
import { t } from '../lib/i18n';
import { own } from '../lib/projects/validate';
import type { Project } from '../lib/projects/types';

/** Which one-time answer a refused start asks for. */
export type ConfirmKind = 'unprotected' | 'partial';

/** A start the helper refused until the user answers: red asks for "보호 없이 이번만 시작", orange for "일부 보호로 시작". */
export interface ProtectionPrompt {
  kind: ConfirmKind;
  status: ProtectionStatus;
  /**
   * The stored paths of the folders to pick again, when the refusal says so: the helper's own list (reason_code
   * folders_stale) or the panel's check before the start. Absent from a helper that only words its reasons.
   */
  stalePaths?: string[];
}

/** The two flags a start carries for one confirmation. They are never stored: a start has them only when the user just pressed the button. */
export interface ConfirmFlags {
  confirm_unprotected?: true;
  confirm_partial?: true;
}

const REFUSAL_KIND: Readonly<Record<string, ConfirmKind | undefined>> = {
  protection_failed: 'unprotected',
  protection_needs_confirm: 'partial',
};

/**
 * The prompt for a helper error, or null when the error is not a protection refusal (or carries no status to show:
 * then the plain error text is shown and the CLI stays unstarted).
 */
export function promptFromError(error: { code?: string; protection?: ProtectionStatus; reason_code?: string; folders?: string[] }): ProtectionPrompt | null {
  const kind = error.code ? REFUSAL_KIND[error.code] : undefined;
  if (!kind || !error.protection) return null;
  const stale = error.reason_code === REASON_FOLDERS_STALE && error.folders ? { stalePaths: [...error.folders] } : {};
  return { kind, status: error.protection, ...stale };
}

/** The refusal the panel makes itself when a check finds stored folders gone: red, like the helper's, so "start without protection" stays the user's choice. */
export function staleFoldersPrompt(stalePaths: readonly string[]): ProtectionPrompt {
  return {
    kind: 'unprotected',
    status: {
      status: 'red',
      reasons: [t('저장된 폴더가 옮겨졌거나 지워졌습니다. 다시 골라 주세요.', 'A saved folder was moved or deleted. Pick it again.')],
      needs_confirm: true,
    },
    stalePaths: [...stalePaths],
  };
}

/** `opts` with exactly the one confirmation `kind` asks for; any earlier confirmation is dropped. */
export function withConfirmation<T extends object>(opts: T & ConfirmFlags, kind: ConfirmKind): T & ConfirmFlags {
  const { confirm_unprotected: _a, confirm_partial: _b, ...base } = opts;
  return { ...base, ...(kind === 'unprotected' ? { confirm_unprotected: true as const } : { confirm_partial: true as const }) } as T & ConfirmFlags;
}

/** `opts` without any confirmation: what is kept to ask again. */
export function withoutConfirmation<T extends object>(opts: T & ConfirmFlags): T {
  const { confirm_unprotected: _a, confirm_partial: _b, ...base } = opts;
  return base as T;
}

const MARKS: Readonly<Record<ProtectionLevel, string>> = { none: '', green: '🟢', orange: '🟠', red: '🔴' };

/** 🟢🟠🔴; nothing for a session that asked for no protection (and so never for a direct chat). */
export const protectionMark = (level: ProtectionLevel): string => MARKS[level];

/** A warning level: the user should know before relying on the CLI's folder protection. */
export const isProtectionWarning = (level: ProtectionLevel): boolean => level === 'orange' || level === 'red';

const LEVEL_RANK: Readonly<Record<ProtectionLevel, number>> = { none: 0, green: 1, orange: 2, red: 3 };

/** The worst of the statuses (red over orange over green); undefined for none. */
export function worstProtection(statuses: readonly (ProtectionStatus | undefined)[]): ProtectionStatus | undefined {
  return statuses.reduce<ProtectionStatus | undefined>((worst, s) => (s && LEVEL_RANK[s.status] > LEVEL_RANK[worst?.status ?? 'none'] ? s : worst), undefined);
}

/** The hover text of a protection sign: its title, then each reason on its own line. */
export function protectionTooltip(status: ProtectionStatus, cliName: string): string {
  return [protectionTitle(status.status, cliName), ...status.reasons].filter(Boolean).join('\n');
}

/** The status line's title, with the CLI's own name (session-screen §6.3). */
export function protectionTitle(level: ProtectionLevel, cliName: string): string {
  switch (level) {
    case 'green':
      return t(`폴더 보호 적용 · ${cliName}`, `Folder protection on · ${cliName}`);
    case 'orange':
      return t('일부 보호', 'Partly protected');
    case 'red':
      return t('보호 실패', 'Protection failed');
    default:
      return '';
  }
}

/** A folder with a path can be given to a CLI; one without (a chat folder) cannot. */
export const hasCliPath = <F extends { path?: string }>(folder: F): folder is F & { path: string } => !!folder.path;

/**
 * The rights a start carries: every project folder that has a path with the level the user chose
 * (a folder not chosen is 'off'; off folders are sent so the helper denies them). No project: no folders; the session then
 * has its own temp folder only (cli-sandbox §3).
 */
export function buildSessionRights(
  project: Pick<Project, 'folders'> | undefined,
  levels: Readonly<Record<string, FolderAccess>>,
  internet: boolean,
): SessionRights {
  const folders = (project?.folders ?? [])
    .filter(hasCliPath)
    .slice(0, MAX_RIGHTS_FOLDERS)
    .map((f) => ({ path: f.path, access: own(levels, f.id) ?? ('off' as const) }));
  return { folders, internet };
}

/** How many folders the session may use (the folders set to 'off' are not counted). */
export const usedFolderCount = (rights: SessionRights): number => rights.folders.filter((f) => f.access !== 'off').length;
