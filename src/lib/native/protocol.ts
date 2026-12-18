/**
 * Native Messaging message types (Section 4.1 & 3.1) and strict validators.
 * Helper inputs are treated as untrusted: every field is validated and reconstructed
 * into a clean object so unexpected fields never pass through. The filesystem paths the helper
 * may send are the picked folder in `folder_picked`, the checked folders in `folders_checked` and the
 * stale folders of a refused start (`folders`), each validated by `isPickedPath`; the first two are
 * relayed only to the panel that asked. Paths in any other message are dropped.
 */

import { ACCOUNT_ENV_NAMES, checkEnvOverride, type AccountEnv, type AccountEnvName } from '../accounts';
import type { EndedSessionRecord } from './ended-session';
import { validTerminalSecret } from '../../../mcp-bridge/src/protocol';

export const TERMINAL_PORT_NAME = 'terminal';

/**
 * Whether a runtime port was opened by one of the extension's own pages. A content script runs in a web
 * page's process and may connect too; its sender carries the page's address, so it is refused: the
 * terminal port can type into the CLI.
 */
export function fromExtensionPage(sender: { id?: string; url?: string } | undefined, extensionId: string): boolean {
  return sender?.id === extensionId && !!sender.url?.startsWith(`chrome-extension://${extensionId}/`);
}

/** Chrome Native Messaging enforces a 1 MiB limit per helper -> extension message. */
export const MAX_NATIVE_PAYLOAD_BYTES = 1024 * 1024;

export type WorkspaceMode = 'assistant' | 'developer';

export type ToolCategory = 'read' | 'memory' | 'ask_user' | 'action' | 'raw' | 'high_risk';

export interface ToolSpec {
  name: string;
  /** The helper treats an empty category as ask. */
  category: ToolCategory | '';
}

export type AgentTier = 'experimental' | 'full' | 'integrated';

export type ActivityState = 'busy' | 'idle';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_user_input'
  | 'waiting_approval'
  | 'waiting_browser'
  | 'quota_exhausted'
  | 'paused'
  | 'failed'
  | 'completed';

export interface DetectedAgent {
  id: string;
  name?: string;
  version?: string;
  tier: AgentTier;
  modes?: WorkspaceMode[];
}

export interface RunningSessionInfo {
  session_id: string;
  workspace_id: string;
  agent: string;
  activity?: ActivityState;
  task_id?: string;
  /** Set only by the service worker from the last task_changed, so a reopened panel can show the title. */
  task_title?: string;
  task_status?: TaskStatus;
  /** The session's folder protection status, as reported in hello. */
  protection?: ProtectionStatus;
  /** The account the panel started this session on. Set only by the service worker, from the panel's `session_account`; never by the helper. */
  account_id?: string;
}

/** The ids an account has: a saved account's (letters, digits, `_`, `-`) or a CLI's own login (`default:<cli>`). */
export const SESSION_ACCOUNT_ID_SHAPE = /^[A-Za-z0-9_:-]{1,64}$/;

/** A sanity bound on hello's sessions[], looser than the helper's own cap; a hello listing more is refused. */
export const MAX_HELLO_SESSIONS = 32;

export interface WorkspaceInfo {
  workspace_id: string;
  mode: WorkspaceMode;
  name: string;
  last_used: string;
}

/** A folder's right for one CLI session (design/0.1.3-cli-sandbox.ko.md §4.1). */
export type FolderAccess = 'rw' | 'ro' | 'off';

/** Must match helper/sandbox.MaxFolders and MaxPathBytes. */
export const MAX_RIGHTS_FOLDERS = 64;
export const MAX_RIGHTS_PATH_BYTES = 1024;

export interface FolderRight {
  /** Absolute path chosen through the helper's folder dialog. */
  path: string;
  access: FolderAccess;
}

/** Session rights sent with start. Absent means no folder protection is requested. */
export interface SessionRights {
  folders: FolderRight[];
  internet: boolean;
}

/** Must match the helper's check_folders limit (host_checkfolders.go). */
export const MAX_CHECK_FOLDERS = 32;
/**
 * Where a stored folder stands, as check_folders answers: `moved` opens but its canonical path is another one;
 * `unavailable` was not answered (outside the home and /Volumes, or not openable for another reason).
 */
export type FolderCheckState = 'ok' | 'missing' | 'not_dir' | 'moved' | 'unavailable';
const FOLDER_CHECK_STATES = new Set<string>(['ok', 'missing', 'not_dir', 'moved', 'unavailable']);
export interface FolderCheck {
  path: string;
  state: FolderCheckState;
  /** Set with `ok` and `moved`: the folder's canonical path. */
  canonical?: string;
}
/** The reason_code of a start refused because a stored folder moved or was deleted: `folders` then lists them. */
export const REASON_FOLDERS_STALE = 'folders_stale';

/** Must match the helper's pick_folder limits (host_folders.go). */
export const MAX_REQUEST_ID_BYTES = 128;
export const MAX_PICKED_PATH_BYTES = 1024;

/** Thinking depths a CLI takes at start; the helper checks the value again for the CLI it starts (adapter/effort.go). */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Per helper agent id: the depths its CLI accepts. A CLI absent here (OpenCode, omp) has no start-time depth. */
export const AGENT_EFFORT_LEVELS: Readonly<Record<string, readonly EffortLevel[]>> = {
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};

/** True when `effort` is a depth the agent's CLI takes. */
export function effortAllowed(agent: string, effort: string): boolean {
  return Object.hasOwn(AGENT_EFFORT_LEVELS, agent) && (AGENT_EFFORT_LEVELS[agent] ?? []).includes(effort as EffortLevel);
}

/** Must match the helper's maxAccountFolders (host_account.go). */
export const MAX_ACCOUNT_FOLDERS = 32;

/** Which prompt the helper's folder dialog shows; the text itself lives in the helper. */
export type PickFolderKind = 'folder' | 'project';

/** Photo types the helper accepts for attach_image (helper/attach). */
export type AttachMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/** Must match helper/attach.MaxBase64Len: the longest base64 text of a 10 MiB photo. */
export const MAX_ATTACH_BASE64_LENGTH = Math.floor((10 * 1024 * 1024 + 2) / 3) * 4;

/** A session's limit windows are few; a message listing more is refused. */
export const MAX_LIMIT_WINDOWS = 8;

/** One limit window of a CLI account. `resets_at_ms` is epoch milliseconds, absent when not reported. */
export interface LimitWindow {
  window: string;
  used_percent: number;
  resets_at_ms?: number;
}

export type ProtectionLevel = 'none' | 'green' | 'orange' | 'red';

/** The helper's folder protection status for a start (cli-sandbox §3). */
export interface ProtectionStatus {
  status: ProtectionLevel;
  reasons: string[];
  needs_confirm: boolean;
}

// ---------- Extension -> Helper (Section 4.1) ----------

export interface Conversation {
  session_id: string;
  available: boolean;
  busy: boolean;
  messages: { role: 'user' | 'assistant'; text: string }[];
}

export type ExtToHelperMessage =
  | { type: 'read_conversation'; session_id: string; request_id: string }
  | { type: 'hello'; version: string }
  | { type: 'refresh_agents'; version: string }
  | { type: 'list_workspaces' }
  | { type: 'add_workspace'; mode: WorkspaceMode; name: string }
  | { type: 'rename_workspace'; workspace_id: string; name: string }
  | { type: 'remove_workspace'; workspace_id: string; delete_data?: true }
  | { type: 'open_folder'; workspace_id: string }
  /** Asks the helper to open the system folder dialog. Answered by folder_picked, folder_pick_cancelled or error. */
  | { type: 'pick_folder'; request_id?: string; kind?: PickFolderKind }
  /** Asks whether each stored folder path is still there. No dialog. Answered by folders_checked or error, both with this request_id. */
  | { type: 'check_folders'; request_id: string; paths: string[] }
  | { type: 'init_workspace'; workspace_id: string; tools: ToolSpec[]; agent?: string }
  /**
   * Saves a photo into the session's own temp folder (the helper picks the folder, never the panel).
   * Answered by image_attached or an error, both with this request_id.
   */
  | { type: 'attach_image'; session_id: string; request_id: string; mime: AttachMime; data_base64: string }
  /** Deletes one photo image_attached returned. Answered by image_removed or an error, both with this request_id. */
  | { type: 'remove_image'; session_id: string; request_id: string; path: string }
  | {
      type: 'start';
      workspace_id: string;
      agent: string;
      task_id?: string;
      resume?: boolean;
      cols: number;
      rows: number;
      mcp: { port: number; token: string };
      rights?: SessionRights;
      /** The user's "보호 없이 이번만 시작" for this start only; never stored. Answers a red status only. */
      confirm_unprotected?: true;
      /**
       * The user's "일부 보호로 시작" for this start only; never stored. Answers an orange status
       * that asks first. If the start turns out red, the helper refuses and asks for confirm_unprotected.
       */
      confirm_partial?: true;
      /**
       * The account's environment (src/lib/accounts.ts): only CODEX_HOME, CLAUDE_CONFIG_DIR, HOME and
       * AGY_CLI_FORCE_FILE_TOKEN_STORAGE, folders under the user's home. The helper checks it again for the
       * agent and refuses anything else. Build it from `envForHelper`; send every override or none.
       */
      profile_env?: AccountEnv;
      /** Thinking depth for this CLI (`AGENT_EFFORT_LEVELS`); absent keeps the CLI's own setting. */
      effort?: EffortLevel;
      /**
       * The folders (HOME, CODEX_HOME, CLAUDE_CONFIG_DIR values) of ALL saved accounts, sent on every start so the
       * session's plan can deny them. At most MAX_ACCOUNT_FOLDERS; the helper drops each that is not a direct
       * child of the home and denies the rest.
       */
      account_folders?: string[];
    }
  | { type: 'input'; session_id: string; data: string }
  | { type: 'resize'; session_id: string; cols: number; rows: number }
  | { type: 'replay'; session_id: string }
  | { type: 'stop'; session_id: string }
  | {
      type: 'audit';
      action: string;
      at?: string;
      session_id?: string;
      workspace_id?: string;
      details?: Record<string, unknown>;
    };

// ---------- Helper -> Extension (Section 4.1 & 3.1) ----------

export type HelperHelloMessage = {
  conversation?: boolean;
  type: 'hello';
  version: string;
  os: string;
  agents: DetectedAgent[];
  /** The helper's current session (the latest started), kept for older panels. */
  session?: RunningSessionInfo | null;
  /** Every running session, oldest first. Absent from helpers that run one session at a time. */
  sessions?: RunningSessionInfo[];
  /**
   * The proof secrets of the sessions listed above, by session id, for the panel's memory only (see
   * terminal-secrets.ts). Taken out of the entries so a session's info never holds one.
   */
  session_secrets?: Record<string, string>;
};

export type HelperToExtMessage =
  | ({ type: 'conversation'; request_id: string } & Conversation)
  | HelperHelloMessage
  | { type: 'workspace_add_cancelled' }
  /** The folder the user picked: its canonical absolute path and last path element. */
  | { type: 'folder_picked'; request_id?: string; path: string; name: string }
  | { type: 'folder_pick_cancelled'; request_id?: string }
  /** The answer to check_folders, one entry per path asked, in order. Relayed only to the panel that asked. */
  | { type: 'folders_checked'; request_id: string; results: FolderCheck[] }
  /** The path of an attached photo in the session's temp folder. Relayed only to the panel that asked. */
  | { type: 'image_attached'; request_id: string; path: string }
  /** The photo of a remove_image is gone. */
  | { type: 'image_removed'; request_id: string }
  /** The CLI's remaining limits, sent when a value changes. An empty list means none are known to still apply. */
  | { type: 'limits'; session_id: string; windows: LimitWindow[] }
  | { type: 'workspaces'; workspaces: WorkspaceInfo[]; workspace_id?: string; seq?: number; done?: boolean }
  /** `session_secret`: the session's proof secret, for the panel's memory only (see terminal-secrets.ts). */
  | { type: 'started'; session_id: string; workspace_id: string; agent: string; protection?: ProtectionStatus; session_secret?: string }
  | { type: 'event'; session_id: string; event: 'pty_output'; data: string }
  | { type: 'replay'; session_id: string; data: string; seq?: number; done?: boolean }
  | { type: 'activity'; session_id: string; state: ActivityState }
  | { type: 'task_changed'; session_id?: string; task_id: string; title: string; status: TaskStatus }
  | { type: 'browser_waiting'; session_id?: string; request_id: string; tool: string }
  | { type: 'browser_resumed'; session_id?: string; request_id: string; tool?: string }
  | { type: 'exit'; session_id: string; code: number; signal?: string; user_stopped?: boolean }
  /** An absent or empty message arrives as ''; the panel then shows its own generic text. */
  | {
      type: 'error';
      message: string;
      code?: string;
      session_id?: string;
      setting_key?: string;
      protection?: ProtectionStatus;
      /** Set on an answer to pick_folder or attach_image: the request it answers. */
      request_id?: string;
      /** Set with folder_not_allowed, folder_unavailable and the attach_image refusals: why, in Korean. */
      reason?: string;
      /** Set on a refused start the panel can act on: REASON_FOLDERS_STALE, with `folders`. */
      reason_code?: string;
      /** With REASON_FOLDERS_STALE: the stored paths (as the panel sent them) to pick again. */
      folders?: string[];
    };

// ---------- Panel <-> Service Worker Port Protocol ----------

export type NativeConnectionState = 'disconnected' | 'connecting' | 'connected' | 'not_installed';

export type PanelToSwMessage =
  | { kind: 'connect' }
  | { kind: 'disconnect' }
  | { kind: 'status' }
  | { kind: 'helper'; message: ExtToHelperMessage }
  /** The account a session runs on, so a record of its end (for "Resume") and a reopened panel know it. The helper never sees it. */
  | { kind: 'session_account'; session_id: string; account_id: string }
  /** An audit event: the service worker queues it in storage and sends it once the helper is connected. */
  | { kind: 'audit'; event: Extract<ExtToHelperMessage, { type: 'audit' }> };

export type SwToPanelMessage =
  | { kind: 'helper'; message: HelperToExtMessage }
  | {
      kind: 'status';
      state: NativeConnectionState;
      error?: string;
      hello?: HelperHelloMessage;
      session?: RunningSessionInfo | null;
      /** Every running session the service worker knows of, oldest first. */
      sessions?: RunningSessionInfo[];
      ended?: EndedSessionRecord;
    };

// ---------- Validation Helpers ----------

const WORKSPACE_MODES = new Set<string>(['assistant', 'developer']);
const TOOL_CATEGORIES = new Set<string>(['read', 'memory', 'ask_user', 'action', 'raw', 'high_risk']);
const TOOL_NAME_RE = /^[A-Za-z0-9_-]+$/;
const AGENT_TIERS = new Set<string>(['experimental', 'full', 'integrated']);
const ACTIVITY_STATES = new Set<string>(['busy', 'idle']);
const TASK_STATUSES = new Set<string>([
  'queued',
  'running',
  'waiting_user_input',
  'waiting_approval',
  'waiting_browser',
  'quota_exhausted',
  'paused',
  'failed',
  'completed',
]);
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const FOLDER_ACCESS = new Set<string>(['rw', 'ro', 'off']);
const PROTECTION_LEVELS = new Set<string>(['none', 'green', 'orange', 'red']);
const MAX_PROTECTION_REASONS = 16;
const MAX_REASON_LENGTH = 500;
const ATTACH_MIMES = new Set<string>(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const LIMIT_WINDOW_RE = /^[0-9a-z]{1,12}$/;
/** Year 3000 in epoch milliseconds, as in helper/limits: larger values are not a time. */
const MAX_EPOCH_MS = 32503680000 * 1000;
const PICK_FOLDER_KINDS = new Set<string>(['folder', 'project']);
/** Controls, format characters (zero width, bidi override, BOM) and line or paragraph separators: they can hide or reorder text. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/u;
const REQUEST_ID_RE = /^[\x21-\x7e]*$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isOptionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';
const isOptionalNonEmptyString = (v: unknown): v is string | undefined => v === undefined || isNonEmptyString(v);
const isPositiveInt = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;

function isValidBase64(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if (v.length > MAX_NATIVE_PAYLOAD_BYTES) return false;
  if (v.length === 0) return true;
  return v.length % 4 === 0 && BASE64_RE.test(v);
}

const utf8Length = (v: string): number => new TextEncoder().encode(v).length;

/** A request id is 1 to 128 printable ASCII characters, as the helper checks it. */
function isRequestId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_REQUEST_ID_BYTES && REQUEST_ID_RE.test(v);
}

/**
 * A folder path as the helper sends it: absolute and canonical, so no empty, `.` or `..` part and no
 * trailing slash, within 1024 bytes and with no control or format characters.
 */
export function isPickedPath(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 2 || !v.startsWith('/') || utf8Length(v) > MAX_PICKED_PATH_BYTES) return false;
  if (CONTROL_CHARS_RE.test(v)) return false;
  return v.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function parseLimitWindow(raw: unknown): LimitWindow | null {
  if (!isRecord(raw) || typeof raw.window !== 'string' || !LIMIT_WINDOW_RE.test(raw.window)) return null;
  const used = raw.used_percent;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return null;
  const out: LimitWindow = { window: raw.window, used_percent: used };
  if (raw.resets_at_ms !== undefined) {
    const at = raw.resets_at_ms;
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 1 || at > MAX_EPOCH_MS) return null;
    out.resets_at_ms = at;
  }
  return out;
}

function parseWorkspaceMode(v: unknown): WorkspaceMode | null {
  return typeof v === 'string' && WORKSPACE_MODES.has(v) ? (v as WorkspaceMode) : null;
}

function parseAgent(raw: unknown): DetectedAgent | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  if (typeof raw.tier !== 'string' || !AGENT_TIERS.has(raw.tier)) return null;
  if (!isOptionalString(raw.name) || !isOptionalString(raw.version)) return null;
  let modes: WorkspaceMode[] | undefined;
  if (raw.modes !== undefined) {
    if (!Array.isArray(raw.modes)) return null;
    modes = [];
    for (const m of raw.modes) {
      const parsed = parseWorkspaceMode(m);
      if (!parsed) return null;
      modes.push(parsed);
    }
  }
  const out: DetectedAgent = { id: raw.id, tier: raw.tier as AgentTier };
  if (raw.name !== undefined) out.name = raw.name;
  if (raw.version !== undefined) out.version = raw.version;
  if (modes !== undefined) out.modes = modes;
  return out;
}

function parseRunningSession(raw: unknown): RunningSessionInfo | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.session_id) || !isNonEmptyString(raw.workspace_id) || !isNonEmptyString(raw.agent)) return null;
  if (raw.activity !== undefined && (typeof raw.activity !== 'string' || !ACTIVITY_STATES.has(raw.activity))) return null;
  if (!isOptionalNonEmptyString(raw.task_id)) return null;
  const out: RunningSessionInfo = {
    session_id: raw.session_id,
    workspace_id: raw.workspace_id,
    agent: raw.agent,
  };
  if (raw.activity !== undefined) out.activity = raw.activity as ActivityState;
  if (raw.task_id !== undefined) out.task_id = raw.task_id;
  // A bad status drops only itself, as on started.
  const protection = raw.protection === undefined ? null : parseProtection(raw.protection);
  if (protection) out.protection = protection;
  return out;
}

/** The well-formed `session_secret` of each listed session, by its id. Entries that were refused are not read. */
function sessionSecretsOf(raw: Record<string, unknown>): Record<string, string> | undefined {
  const entries = [raw.session, ...(Array.isArray(raw.sessions) ? raw.sessions : [])];
  const out: Record<string, string> = {};
  for (const e of entries) {
    if (isRecord(e) && isNonEmptyString(e.session_id) && validTerminalSecret(e.session_secret)) out[e.session_id] = e.session_secret;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Every entry must be valid and ids unique; otherwise the whole list is refused. */
function parseRunningSessions(raw: unknown): RunningSessionInfo[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_HELLO_SESSIONS) return null;
  const out: RunningSessionInfo[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const parsed = parseRunningSession(item);
    if (!parsed || ids.has(parsed.session_id)) return null;
    ids.add(parsed.session_id);
    out.push(parsed);
  }
  return out;
}

function parseWorkspaceInfo(raw: unknown): WorkspaceInfo | null {
  if (!isRecord(raw)) return null;
  const mode = parseWorkspaceMode(raw.mode);
  if (!isNonEmptyString(raw.workspace_id) || !mode || !isNonEmptyString(raw.name)) return null;
  if (raw.last_used !== undefined && typeof raw.last_used !== 'string') return null;
  // Never copy filesystem paths or extra fields from helper responses.
  return {
    workspace_id: raw.workspace_id,
    mode,
    name: raw.name,
    last_used: raw.last_used ?? '',
  };
}

function parseFolderRight(raw: unknown): FolderRight | null {
  if (!isRecord(raw) || typeof raw.access !== 'string' || !FOLDER_ACCESS.has(raw.access)) return null;
  const path = raw.path;
  if (!isNonEmptyString(path) || !path.startsWith('/') || path.includes('\0')) return null;
  if (new TextEncoder().encode(path).length > MAX_RIGHTS_PATH_BYTES) return null;
  return { path, access: raw.access as FolderAccess };
}

/** The account's overrides, or null when any is not an allowed name with a valid value: never a partial account. */
function parseProfileEnv(raw: unknown): AccountEnv | null {
  if (!isRecord(raw)) return null;
  const out: AccountEnv = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || !(ACCOUNT_ENV_NAMES as readonly string[]).includes(name)) return null;
    const check = checkEnvOverride(name, value);
    if (!check.ok) return null;
    out[name as AccountEnvName] = check.value;
  }
  return out;
}

function parseSessionRights(raw: unknown): SessionRights | null {
  if (!isRecord(raw) || !Array.isArray(raw.folders) || raw.folders.length > MAX_RIGHTS_FOLDERS) return null;
  if (typeof raw.internet !== 'boolean') return null;
  const folders: FolderRight[] = [];
  for (const item of raw.folders) {
    const parsed = parseFolderRight(item);
    if (!parsed) return null;
    folders.push(parsed);
  }
  return { folders, internet: raw.internet };
}

function parseProtection(raw: unknown): ProtectionStatus | null {
  if (!isRecord(raw) || typeof raw.status !== 'string' || !PROTECTION_LEVELS.has(raw.status)) return null;
  if (typeof raw.needs_confirm !== 'boolean' || !Array.isArray(raw.reasons) || raw.reasons.length > MAX_PROTECTION_REASONS) return null;
  const reasons: string[] = [];
  for (const reason of raw.reasons) {
    if (typeof reason !== 'string' || reason.length > MAX_REASON_LENGTH) return null;
    reasons.push(reason);
  }
  return { status: raw.status as ProtectionLevel, reasons, needs_confirm: raw.needs_confirm };
}

/** Validates an untrusted message received from the native helper. Returns null if invalid. */
export function parseHelperMessage(raw: unknown): HelperToExtMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;

  switch (raw.type) {
    case 'workspace_add_cancelled':
      return { type: 'workspace_add_cancelled' };

    case 'folder_picked': {
      if (raw.request_id !== undefined && !isRequestId(raw.request_id)) return null;
      if (!isPickedPath(raw.path) || typeof raw.name !== 'string') return null;
      // Only the last part of the path; a name that disagrees with it is not trusted.
      if (raw.name !== raw.path.slice(raw.path.lastIndexOf('/') + 1)) return null;
      const out: Extract<HelperToExtMessage, { type: 'folder_picked' }> = { type: 'folder_picked', path: raw.path, name: raw.name };
      if (raw.request_id !== undefined) out.request_id = raw.request_id;
      return out;
    }

    case 'folder_pick_cancelled': {
      if (raw.request_id !== undefined && !isRequestId(raw.request_id)) return null;
      return raw.request_id === undefined ? { type: 'folder_pick_cancelled' } : { type: 'folder_pick_cancelled', request_id: raw.request_id };
    }

    case 'conversation': {
      if (!isRequestId(raw.request_id) || !isNonEmptyString(raw.session_id) || typeof raw.busy !== 'boolean' || typeof raw.available !== 'boolean' ||
          !Array.isArray(raw.messages) || raw.messages.length > 80 || (!raw.available && raw.messages.length)) return null;
      const messages: Conversation['messages'] = [];
      let size = 0;
      for (const item of raw.messages) {
        if (!isRecord(item) || (item.role !== 'user' && item.role !== 'assistant') || typeof item.text !== 'string') return null;
        size += item.text.length;
        if (size > 100000) return null;
        messages.push({ role: item.role, text: item.text });
      }
      return { type: 'conversation', request_id: raw.request_id, session_id: raw.session_id, busy: raw.busy, available: raw.available, messages };
    }
    case 'folders_checked': {
      if (!isRequestId(raw.request_id) || !Array.isArray(raw.results) || raw.results.length > MAX_CHECK_FOLDERS) return null;
      const results: FolderCheck[] = [];
      for (const item of raw.results) {
        if (!isRecord(item) || !isPickedPath(item.path) || typeof item.state !== 'string' || !FOLDER_CHECK_STATES.has(item.state)) return null;
        if (item.canonical !== undefined && !isPickedPath(item.canonical)) return null;
        results.push({
          path: item.path,
          state: item.state as FolderCheckState,
          ...(item.canonical !== undefined ? { canonical: item.canonical } : {}),
        });
      }
      return { type: 'folders_checked', request_id: raw.request_id, results };
    }

    case 'image_attached': {
      // The path is the session's temp path: relayed only to the panel that asked, like folder_picked.
      if (!isRequestId(raw.request_id) || !isPickedPath(raw.path)) return null;
      return { type: 'image_attached', request_id: raw.request_id, path: raw.path };
    }

    case 'image_removed':
      return isRequestId(raw.request_id) ? { type: 'image_removed', request_id: raw.request_id } : null;

    case 'limits': {
      if (!isNonEmptyString(raw.session_id) || !Array.isArray(raw.windows) || raw.windows.length > MAX_LIMIT_WINDOWS) return null;
      const windows: LimitWindow[] = [];
      const seen = new Set<string>();
      for (const item of raw.windows) {
        const parsed = parseLimitWindow(item);
        // One window of each length; a repeat means the helper's data cannot be trusted.
        if (!parsed || seen.has(parsed.window)) return null;
        seen.add(parsed.window);
        windows.push(parsed);
      }
      return { type: 'limits', session_id: raw.session_id, windows };
    }

    case 'hello': {
      if (!isNonEmptyString(raw.version) || !isNonEmptyString(raw.os) || !Array.isArray(raw.agents)) return null;
      const agents: DetectedAgent[] = [];
      for (const a of raw.agents) {
        const parsed = parseAgent(a);
        if (!parsed) return null;
        agents.push(parsed);
      }
      let session: RunningSessionInfo | null | undefined;
      if (raw.session === null) {
        session = null;
      } else if (raw.session !== undefined) {
        const parsed = parseRunningSession(raw.session);
        if (!parsed) return null;
        session = parsed;
      }
      let sessions: RunningSessionInfo[] | undefined;
      if (raw.sessions !== undefined) {
        const parsed = parseRunningSessions(raw.sessions);
        if (!parsed) return null;
        sessions = parsed;
      }
      const out: HelperHelloMessage = { type: 'hello', version: raw.version, os: raw.os, agents };
      if (raw.conversation === true) out.conversation = true;
      if (session !== undefined) out.session = session;
      if (sessions !== undefined) out.sessions = sessions;
      const secrets = sessionSecretsOf(raw);
      if (secrets) out.session_secrets = secrets;
      return out;
    }

    case 'workspaces': {
      if (!Array.isArray(raw.workspaces)) return null;
      if (!isOptionalNonEmptyString(raw.workspace_id)) return null;
      if (raw.seq !== undefined && (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0)) return null;
      if (raw.done !== undefined && typeof raw.done !== 'boolean') return null;
      const workspaces: WorkspaceInfo[] = [];
      for (const w of raw.workspaces) {
        const parsed = parseWorkspaceInfo(w);
        if (!parsed) return null;
        workspaces.push(parsed);
      }
      const out: Extract<HelperToExtMessage, { type: 'workspaces' }> = { type: 'workspaces', workspaces };
      if (raw.workspace_id !== undefined) out.workspace_id = raw.workspace_id;
      if (raw.seq !== undefined) out.seq = raw.seq;
      if (raw.done !== undefined) out.done = raw.done;
      return out;
    }

    case 'started': {
      if (!isNonEmptyString(raw.session_id) || !isNonEmptyString(raw.workspace_id) || !isNonEmptyString(raw.agent)) return null;
      const out: Extract<HelperToExtMessage, { type: 'started' }> = {
        type: 'started',
        session_id: raw.session_id,
        workspace_id: raw.workspace_id,
        agent: raw.agent,
      };
      // A bad status drops only itself; the session did start.
      const protection = raw.protection === undefined ? null : parseProtection(raw.protection);
      if (protection) out.protection = protection;
      if (validTerminalSecret(raw.session_secret)) out.session_secret = raw.session_secret;
      return out;
    }

    case 'event': {
      if (!isNonEmptyString(raw.session_id) || raw.event !== 'pty_output' || !isValidBase64(raw.data)) return null;
      return { type: 'event', session_id: raw.session_id, event: 'pty_output', data: raw.data };
    }

    case 'replay': {
      if (!isNonEmptyString(raw.session_id) || !isValidBase64(raw.data)) return null;
      if (raw.seq !== undefined && (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0)) return null;
      if (raw.done !== undefined && typeof raw.done !== 'boolean') return null;
      const out: Extract<HelperToExtMessage, { type: 'replay' }> = {
        type: 'replay',
        session_id: raw.session_id,
        data: raw.data,
      };
      if (raw.seq !== undefined) out.seq = raw.seq;
      if (raw.done !== undefined) out.done = raw.done;
      return out;
    }

    case 'activity': {
      if (!isNonEmptyString(raw.session_id) || typeof raw.state !== 'string' || !ACTIVITY_STATES.has(raw.state)) return null;
      return { type: 'activity', session_id: raw.session_id, state: raw.state as ActivityState };
    }

    case 'task_changed': {
      if (!isOptionalNonEmptyString(raw.session_id)) return null;
      if (!isNonEmptyString(raw.task_id) || typeof raw.title !== 'string') return null;
      if (typeof raw.status !== 'string' || !TASK_STATUSES.has(raw.status)) return null;
      const out: Extract<HelperToExtMessage, { type: 'task_changed' }> = {
        type: 'task_changed',
        task_id: raw.task_id,
        title: raw.title,
        status: raw.status as TaskStatus,
      };
      if (raw.session_id !== undefined) out.session_id = raw.session_id;
      return out;
    }

    case 'browser_waiting': {
      if (!isOptionalNonEmptyString(raw.session_id)) return null;
      if (!isNonEmptyString(raw.request_id) || !isNonEmptyString(raw.tool)) return null;
      const out: Extract<HelperToExtMessage, { type: 'browser_waiting' }> = {
        type: 'browser_waiting',
        request_id: raw.request_id,
        tool: raw.tool,
      };
      if (raw.session_id !== undefined) out.session_id = raw.session_id;
      return out;
    }

    case 'browser_resumed': {
      if (!isOptionalNonEmptyString(raw.session_id)) return null;
      if (!isNonEmptyString(raw.request_id) || !isOptionalNonEmptyString(raw.tool)) return null;
      const out: Extract<HelperToExtMessage, { type: 'browser_resumed' }> = {
        type: 'browser_resumed',
        request_id: raw.request_id,
      };
      if (raw.session_id !== undefined) out.session_id = raw.session_id;
      if (raw.tool !== undefined) out.tool = raw.tool;
      return out;
    }

    case 'exit': {
      if (!isNonEmptyString(raw.session_id)) return null;
      if (typeof raw.code !== 'number' || !Number.isInteger(raw.code)) return null;
      if (!isOptionalNonEmptyString(raw.signal)) return null;
      if (raw.user_stopped !== undefined && typeof raw.user_stopped !== 'boolean') return null;
      const out: Extract<HelperToExtMessage, { type: 'exit' }> = {
        type: 'exit',
        session_id: raw.session_id,
        code: raw.code,
      };
      if (raw.signal !== undefined) out.signal = raw.signal;
      if (raw.user_stopped !== undefined) out.user_stopped = raw.user_stopped;
      return out;
    }

    case 'error': {
      if (!isOptionalString(raw.message)) return null;
      if (!isOptionalNonEmptyString(raw.code) || !isOptionalNonEmptyString(raw.session_id)) return null;
      const out: Extract<HelperToExtMessage, { type: 'error' }> = { type: 'error', message: raw.message ?? '' };
      if (raw.code !== undefined) out.code = raw.code;
      if (raw.session_id !== undefined) out.session_id = raw.session_id;
      if (typeof raw.setting_key === 'string' && /^[a-zA-Z.]{1,64}$/.test(raw.setting_key)) out.setting_key = raw.setting_key;
      if (raw.request_id !== undefined) {
        if (!isRequestId(raw.request_id)) return null;
        out.request_id = raw.request_id;
      }
      // A bad reason drops only itself; the message still says the request failed.
      if (typeof raw.reason === 'string' && raw.reason.length > 0 && raw.reason.length <= MAX_REASON_LENGTH && !CONTROL_CHARS_RE.test(raw.reason)) {
        out.reason = raw.reason;
      }
      // The list is trusted only whole, and only with its code; a bad one drops itself and the refusal still stands.
      if (raw.reason_code === REASON_FOLDERS_STALE && Array.isArray(raw.folders) && raw.folders.length <= MAX_RIGHTS_FOLDERS && raw.folders.every(isPickedPath)) {
        out.reason_code = raw.reason_code;
        out.folders = [...raw.folders];
      }
      const protection = raw.protection === undefined ? undefined : parseProtection(raw.protection);
      if (protection) out.protection = protection;
      return out;
    }

    default:
      return null;
  }
}

/** Validates and strips unknown fields from an outbound Extension -> Helper message. */
export function parseExtMessage(raw: unknown): ExtToHelperMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;

  switch (raw.type) {
    case 'hello':
    case 'refresh_agents':
      return isNonEmptyString(raw.version) ? { type: raw.type, version: raw.version } : null;

    case 'list_workspaces':
      return { type: 'list_workspaces' };

    case 'add_workspace': {
      const mode = parseWorkspaceMode(raw.mode);
      if (!mode || !isOptionalString(raw.name)) return null;
      return { type: 'add_workspace', mode, name: raw.name?.trim() ?? '' };
    }

    case 'rename_workspace':
      return isNonEmptyString(raw.workspace_id) && isNonEmptyString(raw.name) && raw.name.trim()
        ? { type: 'rename_workspace', workspace_id: raw.workspace_id, name: raw.name.trim() }
        : null;

    case 'remove_workspace':
      return isNonEmptyString(raw.workspace_id)
        ? { type: 'remove_workspace', workspace_id: raw.workspace_id, ...(raw.delete_data === true ? { delete_data: true as const } : {}) }
        : null;

    case 'open_folder':
      return isNonEmptyString(raw.workspace_id) ? { type: 'open_folder', workspace_id: raw.workspace_id } : null;

    case 'pick_folder': {
      if (raw.request_id !== undefined && !isRequestId(raw.request_id)) return null;
      if (raw.kind !== undefined && (typeof raw.kind !== 'string' || !PICK_FOLDER_KINDS.has(raw.kind))) return null;
      const out: Extract<ExtToHelperMessage, { type: 'pick_folder' }> = { type: 'pick_folder' };
      if (raw.request_id !== undefined) out.request_id = raw.request_id;
      if (raw.kind !== undefined) out.kind = raw.kind as PickFolderKind;
      return out;
    }

    case 'read_conversation':
      return isRequestId(raw.request_id) && isNonEmptyString(raw.session_id) ? { type: 'read_conversation', session_id: raw.session_id, request_id: raw.request_id } : null;
    case 'check_folders': {
      if (!isRequestId(raw.request_id) || !Array.isArray(raw.paths) || raw.paths.length > MAX_CHECK_FOLDERS) return null;
      if (!raw.paths.every(isPickedPath)) return null;
      return { type: 'check_folders', request_id: raw.request_id, paths: [...raw.paths] };
    }

    case 'init_workspace': {
      if (!isNonEmptyString(raw.workspace_id) || !Array.isArray(raw.tools)) return null;
      const tools: ToolSpec[] = [];
      for (const item of raw.tools) {
        if (!isRecord(item) || typeof item.name !== 'string' || !TOOL_NAME_RE.test(item.name) || !isOptionalString(item.category)) {
          return null;
        }
        const category = item.category !== undefined && TOOL_CATEGORIES.has(item.category) ? item.category as ToolCategory : '';
        tools.push({ name: item.name, category });
      }
      if (!isOptionalString(raw.agent)) return null;
      return { type: 'init_workspace', workspace_id: raw.workspace_id, tools, ...(raw.agent ? { agent: raw.agent } : {}) };
    }

    case 'attach_image': {
      if (!isNonEmptyString(raw.session_id) || !isRequestId(raw.request_id)) return null;
      if (typeof raw.mime !== 'string' || !ATTACH_MIMES.has(raw.mime)) return null;
      const data = raw.data_base64;
      if (typeof data !== 'string' || data.length === 0 || data.length > MAX_ATTACH_BASE64_LENGTH || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
        return null;
      }
      return { type: 'attach_image', session_id: raw.session_id, request_id: raw.request_id, mime: raw.mime as AttachMime, data_base64: data };
    }

    case 'remove_image': {
      // Only a path the helper itself returned is worth sending; the helper checks it against the session's folder.
      if (!isNonEmptyString(raw.session_id) || !isRequestId(raw.request_id) || !isPickedPath(raw.path)) return null;
      return { type: 'remove_image', session_id: raw.session_id, request_id: raw.request_id, path: raw.path };
    }

    case 'start': {
      if (!isNonEmptyString(raw.workspace_id) || !isNonEmptyString(raw.agent)) return null;
      if (!isOptionalNonEmptyString(raw.task_id)) return null;
      if (raw.resume !== undefined && typeof raw.resume !== 'boolean') return null;
      if (!isPositiveInt(raw.cols, 1000) || !isPositiveInt(raw.rows, 1000)) return null;
      if (!isRecord(raw.mcp) || !isPositiveInt(raw.mcp.port, 65535) || !isNonEmptyString(raw.mcp.token)) return null;
      const out: Extract<ExtToHelperMessage, { type: 'start' }> = {
        type: 'start',
        workspace_id: raw.workspace_id,
        agent: raw.agent,
        cols: raw.cols,
        rows: raw.rows,
        mcp: { port: raw.mcp.port, token: raw.mcp.token },
      };
      if (raw.task_id !== undefined) out.task_id = raw.task_id;
      if (raw.resume !== undefined) out.resume = raw.resume;
      if (raw.rights !== undefined) {
        const rights = parseSessionRights(raw.rights);
        if (!rights) return null;
        out.rights = rights;
      }
      if (raw.confirm_unprotected === true) out.confirm_unprotected = true;
      if (raw.confirm_partial === true) out.confirm_partial = true;
      if (raw.profile_env !== undefined) {
        const env = parseProfileEnv(raw.profile_env);
        if (!env) return null;
        out.profile_env = env;
      }
      if (raw.account_folders !== undefined) {
        const folders = raw.account_folders;
        if (!Array.isArray(folders) || folders.length > MAX_ACCOUNT_FOLDERS) return null;
        if (!folders.every((f) => typeof f === 'string' && checkEnvOverride('HOME', f).ok)) return null;
        out.account_folders = [...folders] as string[];
      }
      if (raw.effort !== undefined) {
        if (typeof raw.effort !== 'string' || !(EFFORT_LEVELS as readonly string[]).includes(raw.effort)) return null;
        out.effort = raw.effort as EffortLevel;
      }
      return out;
    }

    case 'input': {
      if (!isNonEmptyString(raw.session_id) || typeof raw.data !== 'string' || raw.data.length > MAX_NATIVE_PAYLOAD_BYTES) return null;
      return { type: 'input', session_id: raw.session_id, data: raw.data };
    }

    case 'resize': {
      if (!isNonEmptyString(raw.session_id) || !isPositiveInt(raw.cols, 1000) || !isPositiveInt(raw.rows, 1000)) return null;
      return { type: 'resize', session_id: raw.session_id, cols: raw.cols, rows: raw.rows };
    }

    case 'replay':
      return isNonEmptyString(raw.session_id) ? { type: 'replay', session_id: raw.session_id } : null;

    case 'stop':
      return isNonEmptyString(raw.session_id) ? { type: 'stop', session_id: raw.session_id } : null;

    case 'audit': {
      if (!isNonEmptyString(raw.action)) return null;
      if (!isOptionalString(raw.at) || !isOptionalNonEmptyString(raw.session_id) || !isOptionalNonEmptyString(raw.workspace_id)) return null;
      if (raw.details !== undefined && !isRecord(raw.details)) return null;
      const out: Extract<ExtToHelperMessage, { type: 'audit' }> = { type: 'audit', action: raw.action };
      if (raw.at !== undefined) out.at = raw.at;
      if (raw.session_id !== undefined) out.session_id = raw.session_id;
      if (raw.workspace_id !== undefined) out.workspace_id = raw.workspace_id;
      if (raw.details !== undefined) out.details = { ...raw.details };
      return out;
    }

    default:
      return null;
  }
}

/** Validates a message sent from a panel over the terminal runtime port. */
export function parsePanelMessage(raw: unknown): PanelToSwMessage | null {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return null;
  switch (raw.kind) {
    case 'connect':
      return { kind: 'connect' };
    case 'disconnect':
      return { kind: 'disconnect' };
    case 'status':
      return { kind: 'status' };
    case 'helper': {
      const message = parseExtMessage(raw.message);
      return message ? { kind: 'helper', message } : null;
    }
    case 'session_account':
      return typeof raw.session_id === 'string' && raw.session_id.length > 0 && raw.session_id.length <= MAX_REQUEST_ID_BYTES &&
        typeof raw.account_id === 'string' && SESSION_ACCOUNT_ID_SHAPE.test(raw.account_id)
        ? { kind: 'session_account', session_id: raw.session_id, account_id: raw.account_id }
        : null;
    case 'audit': {
      const event = parseExtMessage(raw.event);
      return event?.type === 'audit' ? { kind: 'audit', event } : null;
    }
    default:
      return null;
  }
}
