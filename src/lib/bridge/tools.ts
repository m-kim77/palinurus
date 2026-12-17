import type { RunningSessionInfo, WorkspaceInfo } from '../native/protocol';
import type { TerminalSettings } from '../settings-store';
import { PERSONAL_TOOLS } from '../agent/personal-tools';
import { getToolDefs, type ToolContext } from '../agent/tools';
import { TabScope } from '../browser/tabscope';
import type { ToolDef } from '../providers/types';
import { delegateToolDefs, type DelegateOffer } from './delegate';
import { getVaultStatus, loadVaultEntries, type VaultEntry } from '../vault/store';

/**
 * Left out for MCP clients (Claude Code, Codex): they show tables and search the web themselves,
 * and present_table would tell them the user already sees a table in the side panel.
 */
const LEFT_OUT = new Set(['present_table', 'web_search']);

/** Only getToolDefs' `tabs ? … : …` looks at it: MCP clients always work in the chat's tabs. */
const SOME_TABS = new TabScope([], 0, new Map());

/** Calls that may return images. Other results stay text: a screenshot with every action would be costly for the client. */
export const IMAGE_TOOLS = new Set(['screenshot', 'read_file', 'view_images']);

/**
 * The tools an MCP client gets: the chat's (getToolDefs) under the same site limit, vault and
 * tool-group settings, and the delegation tools while there is a connection to delegate to or a
 * run kept. The list for before a panel connects (tools.json) is made without `delegate`.
 */
export function bridgeToolDefs(ctx: Pick<ToolContext, 'folders' | 'sites' | 'linkCheck' | 'toolGroups' | 'vault' | 'hasVault' | 'vaultLocked' | 'identity' | 'reader'> & { personal?: boolean; delegate?: DelegateOffer }): ToolDef[] {
  const defs = getToolDefs({
    folders: ctx.folders,
    vision: true,
    tabs: SOME_TABS,
    sites: ctx.sites,
    linkCheck: ctx.linkCheck,
    toolGroups: ctx.toolGroups,
    vault: ctx.vault,
    hasVault: ctx.hasVault,
    vaultLocked: ctx.vaultLocked,
    identity: ctx.identity,
    reader: ctx.reader,
  }).filter((d) => !LEFT_OUT.has(d.name));
  const delegated = ctx.delegate ? delegateToolDefs(ctx.delegate) : [];
  return [...defs, ...(ctx.personal ? PERSONAL_TOOLS : []), ...delegated];
}

/** The vault as an MCP call sees it: the open vault's entries, or that one exists but is locked. */
export interface BridgeVault {
  vault?: VaultEntry[];
  vaultLocked: boolean;
}

/**
 * Read for the list the clients are offered and again for each call, so both agree: a locked vault
 * offers fill_saved (and fill_form's saved), and a call of it gets the user to open the vault.
 */
export async function bridgeVault(): Promise<BridgeVault> {
  const entries = await loadVaultEntries().catch(() => null);
  if (entries) return { vault: entries, vaultLocked: false };
  return { vaultLocked: (await getVaultStatus().catch(() => 'empty')) === 'locked' };
}

/** Only a running terminal's own calls can use that workspace's personal permissions. */
export function personalSession(
  terminal?: { session: RunningSessionInfo | null; workspaces: WorkspaceInfo[] },
  enabled?: TerminalSettings,
): string | undefined {
  const session = terminal?.session;
  if (!enabled?.enabled || !session) return;
  const ws = terminal.workspaces.find(w => w.workspace_id === session.workspace_id);
  if (ws && (ws.mode === 'assistant' || enabled.personalWorkspaces?.includes(ws.workspace_id))) return session.session_id;
}
