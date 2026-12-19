import { t } from '../i18n';

/** What the panel knows about an out-of-date bridge that holds the port; `pid` only when the hub said it. */
export interface StaleHub {
  readonly pid?: number;
}

/** The side panel's notice (Settings, MCP connection): the user restarts the app that started the old bridge. */
export function staleHubNotice(hub: StaleHub): string {
  const pid = hub.pid ? ` (PID ${hub.pid})` : '';
  return t(
    `오래된 MCP 브리지가 연결을 맡고 있어 다른 세션의 브라우저 호출이 실패합니다. 그 브리지를 띄운 앱(예: Codex, Claude Code 세션)을 재시작하세요.${pid}`,
    `An outdated MCP bridge holds the connection, so browser calls from other sessions fail. Restart the app that started that bridge (for example a Codex or Claude Code session).${pid}`,
  );
}

/** The tool error for the calling agent, always English: it can tell the user what to do. */
export function staleHubToolError(hub: StaleHub): string {
  const pid = hub.pid ? ` (PID ${hub.pid})` : '';
  return `This call reached Palinurus through an outdated MCP bridge that does not pass on call signatures, so it gets no tabs. Tell the user: an outdated MCP bridge holds the connection, so browser calls from other sessions fail; they should restart the app that started that bridge (for example a Codex or Claude Code session)${pid}.`;
}
