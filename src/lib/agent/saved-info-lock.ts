/**
 * The per-workspace lock on saved info (workspaces §3.3): the vault fill tools and personal access.
 * It only narrows: a workspace the user did not lock still follows the vault and the settings. The
 * lock is read at every call (ToolContext.savedInfoLocked) and the only way to change it is the
 * panel's work-target row; no tool touches it.
 */
import type { ToolContext } from './tools';

export const SAVED_INFO_LOCKED_TEXT =
  '이 작업 공간은 저장 정보 사용이 잠겨 있어 실행하지 않았습니다. 사용자가 사이드 패널의 작업 대상 줄에서 "저장 정보"를 눌러 허용해야 합니다.';

/** Tools that read or fill saved info. */
export const SAVED_INFO_TOOLS: ReadonlySet<string> = new Set(['fill_saved', 'fill_identity', 'fill_personal', 'list_personal', 'ask_user_info']);

/** Locked, or a lock that cannot be read: the safe side is locked. */
export function savedInfoLocked(ctx: Pick<ToolContext, 'savedInfoLocked'>): boolean {
  if (!ctx.savedInfoLocked) return false;
  try {
    return ctx.savedInfoLocked();
  } catch {
    return true;
  }
}

/**
 * The context a locked workspace's call runs under: no vault entries (so no hints and no saved
 * values), no identity profiles, no personal access, and no unlock card. `vaultLocked` stays true so
 * a fill_form that names a saved value reaches the refusal of the action itself, not a vaguer one.
 */
export function withoutSavedInfo(ctx: ToolContext): ToolContext {
  return { ...ctx, vault: undefined, vaultLocked: true, identity: undefined, unlockVault: undefined, personal: undefined };
}

export const IDENTITY_LOCKED_TEXT =
  'Not sent: saved identities are saved info, and this workspace is locked for it. Only as: "anonymous" can be used here until the user allows saved info in the side panel.';

/** A locked workspace may resend only as "anonymous": any saved identity (named now, or carried from the record) is refused. */
export function identityRefusal(ctx: Pick<ToolContext, 'savedInfoLocked'>, as: string | undefined): string | undefined {
  if (!as || as.trim().toLowerCase() === 'anonymous') return undefined;
  return savedInfoLocked(ctx) ? IDENTITY_LOCKED_TEXT : undefined;
}
