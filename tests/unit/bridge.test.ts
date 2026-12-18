import { describe, expect, it, vi } from 'vitest';
import { readOnlyAll } from '../../src/lib/files/rights';
import { clientLabel, makeProof, randomHex, sameProof } from '../../mcp-bridge/src/protocol';
import { makeSitePolicy } from '../../src/lib/agent/sites';
import { normalizeSettings } from '../../src/lib/settings-store';
import type { FolderSource } from '../../src/lib/files/store';

// The tool definitions only touch chrome.* when their modules load.
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}) },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
  },
});
const { bridgeToolDefs } = await import('../../src/lib/bridge/tools');
const { personalSessionIds } = await import('../../src/lib/bridge/terminal-mode');

const FOLDER = { name: 'Docs' } as FolderSource;
const FULL_TOOL_CONTEXT = {
  folders: [FOLDER],
  toolGroups: { qa: true, dev: true, recon: true },
  hasVault: true,
  personal: true,
  identity: [{ label: 'x' }],
  reader: {},
};
const names = (defs: { name: string }[]) => defs.map((d) => d.name);

describe('bridge handshake proofs', () => {
  it('match only for the same token, role and nonces', async () => {
    const token = randomHex(32);
    const hub = randomHex();
    const peer = randomHex();
    const p = await makeProof(token, 'panel', hub, peer);
    expect(p).toMatch(/^[0-9a-f]{64}$/);
    expect(sameProof(p, await makeProof(token, 'panel', hub, peer))).toBe(true);
    // A panel's proof is worthless as the hub's or a relay's, under another token, or for other nonces.
    expect(sameProof(p, await makeProof(token, 'hub', hub, peer))).toBe(false);
    expect(sameProof(p, await makeProof(token, 'relay', hub, peer))).toBe(false);
    expect(sameProof(p, await makeProof(randomHex(32), 'panel', hub, peer))).toBe(false);
    expect(sameProof(p, await makeProof(token, 'panel', peer, hub))).toBe(false);
    expect(sameProof(undefined, p)).toBe(false);
    expect(sameProof(p.slice(1), p)).toBe(false);
  });

  it('names the clients', () => {
    expect(clientLabel('claude-code')).toBe('Claude Code');
    expect(clientLabel('codex-mcp-client')).toBe('Codex');
    expect(clientLabel('cursor')).toBe('cursor');
    expect(clientLabel()).toBe('MCP');
  });
});

describe('bridge tools', () => {
  it("are the chat's tools under the same settings, without web search and the table tool", () => {
    const all = names(bridgeToolDefs({ folderRights: readOnlyAll(() => [FOLDER]), toolGroups: { qa: true, dev: true } }));
    expect(all).toEqual(expect.arrayContaining(['get_page', 'click', 'type', 'navigate', 'go_forward', 'reload', 'drag', 'find', 'list_tabs', 'switch_tab', 'open_tab', 'close_tab', 'screenshot', 'check_links', 'get_console', 'evaluate_js', 'list_files', 'upload_file']));
    expect(all).not.toContain('present_table');
    expect(all).not.toContain('web_search');
    const plain = names(bridgeToolDefs({ toolGroups: { qa: false, dev: false } }));
    expect(plain).not.toContain('check_links');
    expect(plain).not.toContain('get_console');
    expect(plain).not.toContain('evaluate_js');
    // File & upload tools stay available for session screenshot captures (captures/) even without connected local folders.
    expect(plain).toContain('list_files');
    expect(plain).toContain('upload_file');
    expect(names(bridgeToolDefs({ sites: makeSitePolicy('example.com', ''), toolGroups: { qa: true } }))).toContain('navigate');
  });

  it('offers ask_page only when a reader model connection exists', () => {
    expect(names(bridgeToolDefs({ toolGroups: {} }))).not.toContain('ask_page');
    const reader = { provider: { id: 'p', name: 'Local', kind: 'openai' as const, baseUrl: 'http://localhost:1234/v1', model: 'm' } };
    expect(names(bridgeToolDefs({ toolGroups: {}, reader }))).toContain('ask_page');
  });

  it('requires a live assistant workspace or explicit per-workspace developer opt-in', () => {
    const session = { session_id: 's', workspace_id: 'w', agent: 'agent' };
    const workspace = { workspace_id: 'w', name: 'work', mode: 'developer' as const, last_used: '' };
    const terminal = { session, workspaces: [workspace] };
    expect(personalSessionIds(terminal, { enabled: true })).toEqual([]);
    expect(personalSessionIds(terminal, { enabled: true, personalWorkspaces: ['other'] })).toEqual([]);
    expect(personalSessionIds(terminal, { enabled: true, personalWorkspaces: ['w'] })).toEqual(['s']);
    expect(personalSessionIds({ session, workspaces: [{ ...workspace, mode: 'assistant' }] }, { enabled: true })).toEqual(['s']);
    expect(personalSessionIds({ session, workspaces: [] }, { enabled: true })).toEqual([]);
  });

  it('gates the three personal tools as one group', () => {
    const personal = ['list_personal', 'fill_personal', 'ask_user_info'];
    expect(names(bridgeToolDefs({ personal: true }))).toEqual(expect.arrayContaining(personal));
    expect(names(bridgeToolDefs({ personal: false })).filter(n => personal.includes(n))).toEqual([]);
  });

  it("the bridge's list for before the panel connects is the full list (vitest run -u rewrites it)", async () => {
    const full = JSON.stringify(bridgeToolDefs(FULL_TOOL_CONTEXT), null, 2) + '\n';
    await expect(full).toMatchFileSnapshot('../../mcp-bridge/src/tools.json');
    await expect(full).toMatchFileSnapshot('../../helper/mcpserver/tools.json');
  });

  it('classifies every MCP bridge tool for assistant workspace initialization', async () => {
    const { WORKSPACE_TOOLS } = await import('../../src/lib/native/workspace-tools');
    const categorized = new Set(WORKSPACE_TOOLS.filter(({ category }) => category).map(({ name }) => name));
    // With the delegation tools too: the static lists leave them out, a workspace may still be offered them.
    const offered = names(bridgeToolDefs({ ...FULL_TOOL_CONTEXT, delegate: { models: ['m'], kept: true } }));
    expect(offered).toEqual(expect.arrayContaining(['delegate_task', 'get_delegate_result', 'stop_delegate']));
    expect(offered.filter((name) => !categorized.has(name))).toEqual([]);
    const categories = new Map(WORKSPACE_TOOLS.map(({ name, category }) => [name, category]));
    expect([categories.get('get_delegate_result'), categories.get('stop_delegate'), categories.get('delegate_task')]).toEqual(['read', 'action', 'high_risk']);
    expect(new Set(names(WORKSPACE_TOOLS)).size).toBe(WORKSPACE_TOOLS.length);
  });

  it('uses the design permissions for the browser and helper tools listed in Section 4.5', async () => {
    const { WORKSPACE_TOOLS } = await import('../../src/lib/native/workspace-tools');
    const categories = new Map(WORKSPACE_TOOLS.map(({ name, category }) => [name, category]));
    const allow = [
      'get_page', 'get_page_text', 'list_tabs', 'find', 'search_text', 'get_html', 'list_images',
      'view_images', 'screenshot', 'ask_page', 'memory_query', 'memory_get', 'task_get', 'task_list',
      'list_personal', 'memory_log', 'task_create', 'task_update', 'task_handoff', 'ask_user_info',
      'wait_user', 'click', 'type', 'fill_form', 'fill_personal', 'select_option', 'press_key',
      'scroll', 'hover', 'navigate', 'open_tab', 'switch_tab', 'run_steps',
    ];
    const ask = [
      'evaluate_js', 'upload_file', 'resend_request', 'list_requests', 'get_request',
      'inspect_request', 'get_console',
    ];
    for (const name of allow) expect(['read', 'memory', 'ask_user', 'action'], name).toContain(categories.get(name));
    for (const name of ask) expect(['raw', 'high_risk'], name).toContain(categories.get(name));
  });
});

describe('bridge settings', () => {
  it('keep a valid port and token and drop the rest', () => {
    const token = randomHex(32);
    expect(normalizeSettings({ bridge: { enabled: true, port: 20000, token } }).bridge).toEqual({ enabled: true, port: 20000, token });
    expect(normalizeSettings({ bridge: { enabled: 'yes', port: 80, token: 'short' } }).bridge).toEqual({});
    expect(normalizeSettings({}).bridge).toBeUndefined();
  });
});
