import { t } from '../lib/i18n';

/** Longest helper error text shown in the terminal tab. */
export const MAX_ERROR_TEXT_LENGTH = 300;

/** The helper's start errors in the panel's language, by code; other codes show the helper's own message. */
const HELPER_ERROR_TEXT: Record<string, (() => string) | undefined> = {
  workspace_folder_missing: () => t(
    '이 작업 공간의 폴더가 더 이상 없습니다. 목록에서 삭제한 뒤 새 위치를 추가하세요.',
    'This workspace folder no longer exists. Remove it from the list and add its new location.',
  ),
  unknown_workspace: () => t('등록된 작업 공간을 찾을 수 없습니다.', 'This workspace is no longer registered.'),
  workspace_registry_failed: () => t('작업 공간 목록을 읽거나 저장하지 못했습니다.', 'Could not read or save the workspace list.'),
  workspace_in_use: () => t(
    '실행 중인 세션을 먼저 끝내야 이 작업 공간의 기록을 삭제할 수 있습니다.',
    'End the running session before deleting this workspace\'s records.',
  ),
  workspace_data_delete_failed: () => t(
    '작업 공간은 목록에서 삭제했지만 Palinurus가 보관한 기록은 지우지 못했습니다.',
    'The workspace was removed, but its records could not be deleted.',
  ),
  invalid_workspace_name: () => t('작업 공간 이름을 입력하세요.', 'Enter a workspace name.'),
  workspace_name_too_long: () => t('작업 공간 이름이 너무 깁니다.', 'The workspace name is too long.'),
  folder_selection_failed: () => t('작업 공간 폴더를 선택하지 못했습니다.', 'Could not select a workspace folder.'),
  invalid_workspace_folder: () => t(
    '홈 폴더나 파일 시스템의 최상위 폴더를 제외한 기존 폴더를 선택하세요.',
    'Choose an existing folder other than your home folder or the filesystem root.',
  ),
  workspace_mode_conflict: () => t(
    '이 폴더가 이미 다른 모드로 등록되어 있습니다.',
    'This folder is already registered in a different mode.',
  ),
  start_in_progress: () => t('에이전트를 시작하는 중입니다. 잠시 후 다시 시도하세요.', 'An agent is already starting. Try again in a moment.'),
  start_failed: () => t('선택한 에이전트를 시작하지 못했습니다.', 'Could not start the selected agent.'),
  unknown_agent: () => t('선택한 에이전트를 찾을 수 없습니다.', 'Could not find the selected agent.'),
  open_folder_failed: () => t('작업 공간 폴더를 열지 못했습니다.', 'Could not open the workspace folder.'),
  init_workspace_failed: () => t('작업 공간 폴더를 초기화하지 못했습니다.', 'Could not initialize the workspace folder.'),
  invalid_tools: () => t('작업 공간의 도구 목록이 올바르지 않습니다.', 'The workspace tool list is invalid.'),
  NOT_CONNECTED: () => t('로컬 헬퍼에 연결되지 않았습니다.', 'The local helper is not connected.'),
  version_mismatch: () => t('확장과 헬퍼의 버전이 다릅니다.', 'The extension and helper versions differ.'),
  workspace_not_initialized: () => t(
    '이 폴더의 Claude 설정(.claude/settings.json, .claude/hooks/guard)이 Palinurus가 만든 것이 아니거나 보호 규칙이 빠져 있습니다. 비서 모드에서 쓸 빈 폴더를 선택하세요.',
    'This folder\'s Claude settings (.claude/settings.json, .claude/hooks/guard) were not created by Palinurus or are missing its protection. Choose an empty folder for assistant mode.',
  ),
  workspace_runs_code: () => t(
    '이 폴더에 선택한 에이전트가 실행할 훅·플러그인·도구 설정이 있어 비서 모드로 시작하지 않았습니다. 그 설정을 지우거나 빈 폴더를 고르세요.',
    'This folder has hook, plugin or tool settings the selected agent would run, so assistant mode did not start. Remove them or choose an empty folder.',
  ),
  cli_node_not_found: () => t(
    '선택한 에이전트를 실행할 Node.js를 찾을 수 없습니다. Node.js를 설치하거나 셸 PATH에 추가한 뒤 헬퍼를 다시 연결하세요.',
    'The selected agent requires Node.js, but node was not found. Install Node.js or add it to your shell PATH, then reconnect the helper.',
  ),
  cli_not_installed: () => t(
    '선택한 에이전트가 설치되어 있지 않거나 찾을 수 없습니다. 설치한 뒤 다시 시도하세요.',
    'The selected agent is not installed or could not be found. Install it, then try again.',
  ),
  mcp_unavailable: () => t(
    '에이전트에 브라우저 연결을 넘기지 못했습니다(포트 또는 토큰 없음). Palinurus 확장을 다시 불러온 뒤 시도하세요.',
    'Palinurus could not give the agent its browser connection (port or token missing). Reload the Palinurus extension and try again.',
  ),
  unsupported_workspace_mode: () => t(
    '선택한 에이전트는 이 작업 공간의 모드에서 쓸 수 없습니다. 다른 에이전트나 작업 공간을 고르세요.',
    'The selected agent cannot run in this workspace\'s mode. Choose another agent or workspace.',
  ),
  codex_config_conflict: () => t(
    'Codex config.toml의 Palinurus MCP 항목이 안전하게 바꿀 수 없는 형태입니다. mcp_servers 아래 palinurus 항목을 지우거나 단순하게 고친 뒤 다시 시작하세요.',
    'Your Codex config.toml has a Palinurus MCP entry in a form Palinurus cannot replace safely. Remove or simplify the palinurus entry under mcp_servers, then start again.',
  ),
  codex_config_inline_servers: () => t(
    'Codex config.toml이 mcp_servers를 한 줄 인라인 표로 적고 있어 Palinurus 서버를 더할 수 없습니다. [mcp_servers.<이름>] 표 형태로 고친 뒤 다시 시작하세요.',
    'Your Codex config.toml writes mcp_servers as one inline table, which Palinurus cannot add its server to. Rewrite it as [mcp_servers.<name>] tables, then start again.',
  ),
  cli_config_invalid: () => t(
    '선택한 에이전트의 MCP 설정 파일이 올바른 JSON 객체가 아닙니다. 파일을 고치거나 지운 뒤 다시 시작하세요.',
    'The selected agent\'s MCP config file is not a valid JSON object. Fix or remove it, then start again.',
  ),
  session_limit: () => t(
    'CLI 세션은 한 번에 8개까지 열 수 있습니다. 다른 세션을 종료한 뒤 다시 시작해 주세요.',
    'Up to 8 CLI sessions can run at once. End another session, then start again.',
  ),
  unprotected_session_busy: () => t(
    '폴더 보호 없이 실행 중인 agy·OpenCode 같은 CLI 세션이 이미 있습니다. 이런 CLI는 보호 없이 한 번에 하나만 열 수 있습니다. 그 세션을 종료하거나 폴더 보호를 켜고 다시 시작해 주세요.',
    'An agy, OpenCode or similar CLI session is already running without folder protection, and only one such session can run unprotected. End it, or turn on folder protection, then start again.',
  ),
  folder_dialog_busy: () => t(
    '폴더 선택 창이 이미 열려 있습니다. 먼저 그 창을 마치거나 닫으세요.',
    'A folder dialog is already open. Finish or close it first.',
  ),
  invalid_profile_env: () => t(
    '이 계정의 환경 설정이 올바르지 않아 시작하지 않았습니다. 설정에서 계정의 폴더를 확인하세요.',
    'This account\'s environment settings are invalid, so nothing was started. Check the account\'s folder in Settings.',
  ),
  profile_env_not_for_agent: () => t(
    '이 계정의 설정은 선택한 CLI에서 쓸 수 없는 항목을 포함합니다. 계정의 CLI와 설정을 확인하세요.',
    'This account sets something the selected CLI does not use. Check the account\'s CLI and settings.',
  ),
  profile_env_folder_refused: () => t(
    '이 계정의 폴더를 쓸 수 없습니다. 홈 폴더 바로 아래의 전용 폴더(~/이름 또는 ~/.이름)여야 하고, Documents나 Library 같은 기존 폴더나 다른 CLI의 폴더는 안 됩니다.',
    'This account\'s folder cannot be used. It must be its own folder directly under your home (~/name or ~/.name), not a folder like Documents or Library, nor another CLI\'s folder.',
  ),
  profile_env_unsupported: () => t(
    '선택한 CLI는 계정별 환경 설정을 지원하지 않습니다. 기본 계정으로 시작하세요.',
    'The selected CLI does not support per-account settings. Start it with its default account.',
  ),
  invalid_effort: () => t('생각 깊이 값이 올바르지 않습니다. 목록에서 다시 고르세요.', 'The thinking depth is not valid. Choose one from the list.'),
  effort_unsupported: () => t(
    '선택한 CLI는 시작할 때 생각 깊이를 정할 수 없습니다. 깊이를 "CLI 기본값"으로 두고 시작하세요.',
    'The selected CLI cannot take a thinking depth at start. Leave it on the CLI\'s default and start again.',
  ),
  protection_failed: () => t(
    '폴더 보호를 적용하지 못해 CLI를 시작하지 않았습니다. 이유를 확인하고, 보호 없이 시작하려면 "보호 없이 이번만 시작"을 누르세요.',
    'Folder protection could not be applied, so the CLI was not started. Check the reasons; to start without protection, press "Start once without protection".',
  ),
  protection_needs_confirm: () => t(
    '이 세션은 폴더 보호가 일부만 적용됩니다. 이유를 확인하고, 그래도 시작하려면 "일부 보호로 시작"을 누르세요.',
    'Folder protection only partly applies to this session. Check the reasons; to start anyway, press "Start with partial protection".',
  ),
  pick_failed: () => t('폴더 선택 창을 열지 못했습니다.', 'Could not open the folder dialog.'),
  pick_in_progress: () => t('폴더 선택 창이 이미 열려 있습니다. 먼저 그 창을 마치거나 닫으세요.', 'A folder dialog is already open. Finish or close it first.'),
  pick_timeout: () => t('폴더 선택 창이 너무 오래 열려 있어 닫았습니다. 다시 눌러 주세요.', 'The folder dialog stayed open too long and was closed. Try again.'),
  folder_dialog_timeout: () => t('폴더 선택 창이 너무 오래 열려 있어 닫았습니다. 다시 눌러 주세요.', 'The folder dialog stayed open too long and was closed. Try again.'),
  folder_not_allowed: () => t('이 폴더는 CLI에 줄 수 없습니다. 다른 폴더를 고르세요.', 'This folder cannot be given to a CLI. Choose another folder.'),
  folder_unavailable: () => t('이 폴더를 확인하지 못했습니다. 폴더가 있는지, 접근할 수 있는지 확인하세요.', 'This folder could not be checked. Make sure it exists and can be opened.'),
  invalid_pick_kind: () => t('폴더 선택 창의 종류가 올바르지 않습니다.', 'The folder dialog kind is not valid.'),
  account_protection_unsupported: () => t(
    '이 계정의 설정 폴더로는 아직 폴더 보호를 적용할 수 없습니다. 보호 없이 시작하거나 기본 계정을 쓰세요.',
    'Folder protection cannot be applied to this account\'s config folder yet. Start without protection, or use the default account.',
  ),
};

/** Plain, length-capped text for a helper error; control characters are dropped, empty falls back to a generic line. */
export function describeHelperError(message: string | undefined, code?: string, settingKey?: string): string {
  if (code === 'workspace_local_settings_conflict') {
    return settingKey
      ? t(
        `비서 모드에서 .claude/settings.local.json의 ${settingKey} 설정을 허용할 수 없습니다. 해당 설정을 검토하거나 비서 모드에 쓸 다른 폴더를 선택하세요.`,
        `Assistant mode does not allow ${settingKey} in .claude/settings.local.json. Review that setting or choose another folder for assistant mode.`,
      )
      : t(
        '비서 모드에서 .claude/settings.local.json을 읽을 수 없습니다. 일반 파일인지, 내용이 올바른 JSON 객체인지 확인하세요.',
        'Assistant mode could not read .claude/settings.local.json. Check that it is a regular file containing a valid JSON object.',
      );
  }
  const known = code && Object.hasOwn(HELPER_ERROR_TEXT, code) ? HELPER_ERROR_TEXT[code]?.() : undefined;
  if (known) return known;
  // eslint-disable-next-line no-control-regex
  const cleaned = (message ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return t('터미널에서 문제가 생겼습니다. 헬퍼 연결을 확인해 주세요.', 'Something went wrong with the terminal. Check the helper connection.');
  return cleaned.length > MAX_ERROR_TEXT_LENGTH ? `${cleaned.slice(0, MAX_ERROR_TEXT_LENGTH - 1)}…` : cleaned;
}
