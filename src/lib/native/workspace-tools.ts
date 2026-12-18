import { PERSONAL_TOOLS } from '../agent/personal-tools';
import type { ToolCategory, ToolSpec } from './protocol';

// Cover every tool the panel can expose, including groups enabled after a workspace is created.
// The bridge catalog test checks this list against bridgeToolDefs with all groups enabled.
const browserTools = {
  get_page: 'read',
  get_page_text: 'read',
  list_tabs: 'read',
  find: 'read',
  search_text: 'read',
  get_html: 'read',
  list_images: 'read',
  view_images: 'read',
  view_hidden: 'read',
  screenshot: 'read',
  ask_page: 'read',
  check_accessibility: 'read',
  endpoint_map: 'read',
  check_security_headers: 'read',
  list_files: 'read',
  read_file: 'read',

  click: 'action',
  type: 'action',
  fill_form: 'action',
  select_option: 'action',
  press_key: 'action',
  scroll: 'action',
  hover: 'action',
  navigate: 'action',
  open_tab: 'action',
  switch_tab: 'action',
  run_steps: 'action',
  drag: 'action',
  load_all: 'action',
  go_back: 'action',
  go_forward: 'action',
  reload: 'action',
  wait: 'action',
  check_links: 'action',

  list_requests: 'raw',
  get_request: 'raw',
  inspect_request: 'raw',
  get_console: 'raw',
  get_storage: 'raw',
  search_sources: 'raw',
  get_source: 'raw',
  list_sockets: 'raw',
  get_frames: 'raw',

  evaluate_js: 'high_risk',
  upload_file: 'high_risk',
  resend_request: 'high_risk',
  close_tab: 'high_risk',
  compare_access: 'high_risk',
  fill_saved: 'high_risk',
  fill_identity: 'high_risk',

  // Delegation (delegate-task §3): offered only while a connection is chosen for it or a run is kept.
  get_delegate_result: 'read',
  stop_delegate: 'action',
  delegate_task: 'high_risk',
} satisfies Record<string, ToolCategory>;

// The helper implements these MCP tools but adds permission rules only for names in init_workspace.
const helperTools = {
  task_get: 'read',
  task_list: 'read',
  memory_get: 'read',
  memory_query: 'read',
  task_create: 'memory',
  task_update: 'memory',
  task_handoff: 'memory',
  memory_log: 'memory',
  memory_update: 'memory',
  memory_delete: 'high_risk',
  wait_user: 'ask_user',
} satisfies Record<string, ToolCategory>;

export const WORKSPACE_TOOLS: ToolSpec[] = [
  ...Object.entries(browserTools).map(([name, category]) => ({ name, category })),
  ...PERSONAL_TOOLS.map(({ name, category }) => ({ name, category })),
  ...Object.entries(helperTools).map(([name, category]) => ({ name, category })),
];
