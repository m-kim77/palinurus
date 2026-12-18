import { t } from '../lib/i18n';
import type { AgentTier, DetectedAgent, RunningSessionInfo, WorkspaceInfo, WorkspaceMode } from '../lib/native/protocol';

/** One-line helper installer command (Section 4.3). */
export const HELPER_INSTALL_CMD = 'curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh';

export interface NavigatorLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

/** True on macOS. 0.1.3 ships macOS only; other platforms see a "coming soon" notice (Section 6). */
export function isMacPlatform(nav?: NavigatorLike): boolean {
  const info: NavigatorLike | undefined =
    nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorLike) : undefined);
  if (!info) return false;
  const uaPlatform = info.userAgentData?.platform;
  if (typeof uaPlatform === 'string' && uaPlatform.length > 0) {
    return /mac/i.test(uaPlatform);
  }
  if (typeof info.platform === 'string' && info.platform.length > 0) {
    return /mac/i.test(info.platform);
  }
  if (typeof info.userAgent === 'string' && info.userAgent.length > 0) {
    return /macintosh|mac os x/i.test(info.userAgent);
  }
  return false;
}

/** Decodes a base64 string into raw UTF-8 bytes so xterm.js handles split multi-byte characters cleanly. */
export function decodeBase64Bytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/** Keeps the agents whose adapter declares the mode. The tier is only a label and never decides it (decision 2-1). */
export function filterAgentsForWorkspace(agents: readonly DetectedAgent[], mode: WorkspaceMode): DetectedAgent[] {
  return agents.filter((agent) => {
    if (agent.modes && !agent.modes.includes(mode)) return false;
    return true;
  });
}

export function agentTierLabel(tier: AgentTier): string {
  switch (tier) {
    case 'full':
      return t('완전', 'Full');
    case 'experimental':
      return t('실험', 'Experimental');
    case 'integrated':
      return t('통합', 'Integrated');
  }
}

export function workspaceModeLabel(mode: WorkspaceMode): string {
  return mode === 'assistant' ? t('비서', 'Assistant') : t('개발자', 'Developer');
}

export function workspaceModeHint(mode: WorkspaceMode): string {
  return mode === 'assistant'
    ? t(
        '비서 모드는 작업 폴더를 운영체제 수준으로 보호하고, 안전한 브라우저 도구는 묻지 않고 실행합니다. Codex·agy·OpenCode는 실험 등급입니다.',
        'Assistant mode protects the workspace at the operating-system level and runs safe browser tools without asking. Codex, agy and OpenCode are experimental.',
      )
    : t('개발자 모드는 CLI의 기본 권한 설정을 사용합니다.', 'Developer mode uses the CLI’s own permission settings.');
}

export function terminalViewModeHint(mode: 'background' | 'view'): string {
  return mode === 'background'
    ? t('에이전트가 작업하는 탭을 접힌 그룹에 모읍니다.', 'Keeps the agent’s working tabs in a collapsed group.')
    : t('에이전트가 작업하는 탭을 앞으로 가져옵니다.', 'Brings the agent’s working tab to the front.');
}

/** The workspace name for the status bar; a removed workspace gets a plain label, never its internal id. */
export function statusWorkspaceLabel(workspace: WorkspaceInfo | undefined, session: RunningSessionInfo | null): string {
  if (workspace) return workspace.name;
  return session ? t('삭제된 작업 공간', 'Removed workspace') : '—';
}

/** The "this CLI cannot run in this mode" notice shown instead of silently switching the chosen CLI. */
export function agentModeUnsupportedMessage(): string {
  return t('이 CLI는 비서 모드를 지원하지 않습니다', 'This CLI does not support assistant mode');
}
