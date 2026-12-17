import { describe, expect, it, vi } from 'vitest';
import type { ExtToHelperMessage, HelperToExtMessage, PanelToSwMessage, SwToPanelMessage } from '../../src/lib/native/protocol';
import { setLang } from '../../src/lib/i18n';
import { TerminalClient } from '../../src/sidepanel/terminal';

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function makeRig() {
  const listeners = new Set<(m: SwToPanelMessage) => void>();
  const posted: PanelToSwMessage[] = [];
  const port = {
    name: 'terminal',
    postMessage: (m: PanelToSwMessage) => void posted.push(m),
    disconnect: vi.fn(),
    onMessage: { addListener: (f: (m: SwToPanelMessage) => void) => listeners.add(f), removeListener: (f: (m: SwToPanelMessage) => void) => listeners.delete(f) },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
  };
  const client = new TerminalClient({
    connectPort: () => port as unknown as chrome.runtime.Port,
    hasPermission: async () => false,
    endedSessionStore: { load: async () => null, save: async () => {}, clear: async () => {} },
  });
  client.attach();
  const emit = (m: SwToPanelMessage) => listeners.forEach((f) => f(m));
  const helper = (message: HelperToExtMessage) => emit({ kind: 'helper', message });
  const sent = (type: ExtToHelperMessage['type']) =>
    posted.flatMap((m) => (m.kind === 'helper' && m.message.type === type ? [m.message] : []));
  const out: Array<{ text: string; source: string }> = [];
  client.subscribeOutput((bytes, source) => out.push({ text: text(bytes), source }));
  return { client, emit, helper, sent, out, posted };
}


import type { ProtectionStatus } from '../../src/lib/native/protocol';
import { laneGrantOf, setLaneGrant } from '../../src/lib/files/rights';
import { grantProvenTerminalLane, setTerminalGrant } from '../../src/lib/files/terminal-grants';
import {
  buildSessionRights,
  defaultInternet,
  promptFromError,
  protectionMark,
  usedFolderCount,
  withConfirmation,
  withoutConfirmation,
} from '../../src/sidepanel/terminal-protection';
import { assignStarted } from '../../src/sidepanel/sessions/session-starts';
import { describeHelperError } from '../../src/sidepanel/terminal-errors';

const RED: ProtectionStatus = { status: 'red', reasons: ['설정을 만들지 못했습니다'], needs_confirm: true };
const ORANGE: ProtectionStatus = { status: 'orange', reasons: ['agy가 범위 밖 파일을 물어볼 수 있습니다'], needs_confirm: true };
const BASE = { workspace_id: 'w1', agent: 'codex', cols: 80, rows: 24, mcp: { port: 1, token: 't' }, account_folders: [] as string[], rights: { folders: [], internet: false } };

describe('protection status mapping', () => {
  it('maps the two refusals to a prompt, and nothing else', () => {
    expect(promptFromError({ code: 'protection_failed', protection: RED })).toEqual({ kind: 'unprotected', status: RED });
    expect(promptFromError({ code: 'protection_needs_confirm', protection: ORANGE })).toEqual({ kind: 'partial', status: ORANGE });
    expect(promptFromError({ code: 'protection_failed' })).toBeNull();
    expect(promptFromError({ code: 'start_failed', protection: RED })).toBeNull();
  });
  it('marks the levels, and nothing for none', () => {
    expect(['green', 'orange', 'red', 'none'].map((l) => protectionMark(l as ProtectionStatus['status']))).toEqual(['🟢', '🟠', '🔴', '']);
  });
  it('defaults the internet on for developer mode and off for assistant mode', () => {
    expect([defaultInternet('developer'), defaultInternet('assistant'), defaultInternet(undefined)]).toEqual([true, false, false]);
  });
  it('has a Korean message for each protection code', () => {
    setLang('ko');
    expect(describeHelperError(undefined, 'protection_failed')).toContain('보호 없이 이번만 시작');
    expect(describeHelperError(undefined, 'protection_needs_confirm')).toContain('일부 보호');
    expect(describeHelperError(undefined, 'pick_in_progress')).toContain('폴더 선택 창');
  });
});

describe('confirmation flags', () => {
  it('a confirmation carries exactly one flag and can be taken off again', () => {
    expect(withConfirmation(BASE, 'unprotected')).toMatchObject({ confirm_unprotected: true });
    expect(withConfirmation(BASE, 'unprotected')).not.toHaveProperty('confirm_partial');
    const partial = withConfirmation(withConfirmation(BASE, 'unprotected'), 'partial');
    expect(partial).toMatchObject({ confirm_partial: true });
    expect(partial).not.toHaveProperty('confirm_unprotected');
    expect(withoutConfirmation(partial)).toEqual(BASE);
  });
});

describe('the rights a start sends', () => {
  const project = { folders: [{ id: 'a', name: 'a', path: '/p/a' }, { id: 'b', name: 'b', path: '/p/b' }, { id: 'c', name: 'c', handleId: 'h' }] };
  it('sends every folder with a path (unchosen ones as off) and skips chat-only folders', () => {
    const rights = buildSessionRights(project, { a: 'rw' }, true);
    expect(rights).toEqual({ folders: [{ path: '/p/a', access: 'rw' }, { path: '/p/b', access: 'off' }], internet: true });
    expect(usedFolderCount(rights)).toBe(1);
  });
  it('without a project sends no folders but still asks for protection', () => {
    expect(buildSessionRights(undefined, {}, false)).toEqual({ folders: [], internet: false });
  });
});

describe('a refused start (confirm gating)', () => {
  it('a red status holds the start until the user confirms, then sends once with the flag and never again', () => {
    const rig = makeRig();
    rig.client.startSession(BASE);
    expect(rig.sent('start')).toHaveLength(1);
    expect(rig.sent('start')[0]).not.toHaveProperty('confirm_unprotected');
    rig.helper({ type: 'error', code: 'protection_failed', message: 'x', protection: RED });
    const snap = rig.client.getSnapshot();
    expect(snap.protectionPrompt).toEqual({ kind: 'unprotected', status: RED });
    expect(snap.lastError).toBeUndefined();
    expect(snap.starting).toBe(false);
    expect(snap.sessions).toEqual([]);
    // Nothing was sent by itself.
    expect(rig.sent('start')).toHaveLength(1);

    rig.client.confirmProtection();
    expect(rig.sent('start')).toHaveLength(2);
    expect(rig.sent('start')[1]).toMatchObject({ confirm_unprotected: true, rights: BASE.rights });
    expect(rig.client.getSnapshot().protectionPrompt).toBeUndefined();
    rig.helper({ type: 'started', session_id: 's1', workspace_id: 'w1', agent: 'codex', protection: { ...RED, needs_confirm: false } });
    expect(rig.client.getSnapshot().sessions[0]?.protection?.status).toBe('red');

    // The next start asks again: the confirmation was not remembered.
    rig.client.startSession(BASE);
    expect(rig.sent('start')[2]).not.toHaveProperty('confirm_unprotected');
    rig.client.confirmProtection();
    expect(rig.sent('start')).toHaveLength(3);
  });

  it('an orange refusal is answered with the partial flag only', () => {
    const rig = makeRig();
    rig.client.startSession(BASE);
    rig.helper({ type: 'error', code: 'protection_needs_confirm', message: 'x', protection: ORANGE });
    rig.client.confirmProtection();
    const second = rig.sent('start')[1];
    expect(second).toMatchObject({ confirm_partial: true });
    expect(second).not.toHaveProperty('confirm_unprotected');
  });

  it('declining forgets the refused start', () => {
    const rig = makeRig();
    rig.client.startSession(BASE);
    rig.helper({ type: 'error', code: 'protection_failed', message: 'x', protection: RED });
    rig.client.dismissProtection();
    expect(rig.client.getSnapshot().protectionPrompt).toBeUndefined();
    rig.client.confirmProtection();
    expect(rig.sent('start')).toHaveLength(1);
  });
});

describe('the helper folder dialog', () => {
  it('resolves the picked folder, null on cancel, and rejects with the helper reason', async () => {
    const rig = makeRig();
    const first = rig.client.pickFolder('project');
    const [req] = rig.sent('pick_folder') as { request_id: string; kind: string }[];
    expect(req).toMatchObject({ kind: 'project' });
    rig.helper({ type: 'folder_picked', request_id: req!.request_id, path: '/p/a', name: 'a' });
    await expect(first).resolves.toEqual({ path: '/p/a', name: 'a' });

    const second = rig.client.pickFolder();
    const id2 = (rig.sent('pick_folder')[1] as { request_id: string }).request_id;
    rig.helper({ type: 'folder_pick_cancelled', request_id: id2 });
    await expect(second).resolves.toBeNull();

    const third = rig.client.pickFolder();
    const id3 = (rig.sent('pick_folder')[2] as { request_id: string }).request_id;
    rig.helper({ type: 'error', code: 'folder_not_allowed', message: 'm', request_id: id3, reason: '홈 폴더는 줄 수 없습니다' });
    await expect(third).rejects.toThrow('홈 폴더는 줄 수 없습니다');
  });
});

describe('the start rights reach the session lane only once it is proven', () => {
  const grant = { projectId: 'p', version: 1, folders: [{ sourceId: 'f1', level: 'ro' as const }] };
  it('sets the grant once for the proven session, and not for a session without one', () => {
    setLaneGrant('lane-a', undefined);
    setLaneGrant('lane-b', undefined);
    setTerminalGrant('s1', grant);
    grantProvenTerminalLane('lane-a', 's2');
    expect(laneGrantOf('lane-a')).toBeUndefined();
    grantProvenTerminalLane('lane-a', 's1');
    expect(laneGrantOf('lane-a')).toBe(grant);
    // A later call does not overwrite a grant the lane has since been given.
    const lowered = { ...grant, version: 2 };
    setLaneGrant('lane-a', lowered);
    grantProvenTerminalLane('lane-a', 's1');
    expect(laneGrantOf('lane-a')).toBe(lowered);
    setTerminalGrant('s1', undefined);
    grantProvenTerminalLane('lane-b', 's1');
    expect(laneGrantOf('lane-b')).toBeUndefined();
    setLaneGrant('lane-a', undefined);
  });
  it('binds the start to the first new session of its CLI', () => {
    const started = { rights: { folders: [], internet: false } };
    const sessions = [{ session_id: 'old', workspace_id: 'w', agent: 'codex' }, { session_id: 'new', workspace_id: 'w', agent: 'codex' }];
    const r = assignStarted(new Map(), sessions, { agent: 'codex', known: new Set(['old']), started });
    expect(r.took?.sessionId).toBe('new');
    expect(r.map.get('new')).toBe(started);
    expect(assignStarted(new Map(), sessions, { agent: 'claude', known: new Set(), started }).took).toBeUndefined();
  });
});
