import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtToHelperMessage, HelperToExtMessage, PanelToSwMessage, RunningSessionInfo, SwToPanelMessage } from '../../src/lib/native/protocol';
import { SessionBuffers } from '../../src/sidepanel/terminal-buffers';
import { MAX_ENDED_SESSIONS, MAX_HELPER_SESSIONS, TerminalClient, type OutputSource } from '../../src/sidepanel/terminal';

const b64 = (s: string) => Buffer.from(s).toString('base64');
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
  const out: Array<{ text: string; source: OutputSource }> = [];
  client.subscribeOutput((bytes, source) => out.push({ text: text(bytes), source }));
  return { client, emit, helper, sent, out, posted };
}

const info = (id: string, agent = 'claude', extra: Partial<RunningSessionInfo> = {}): RunningSessionInfo => ({ session_id: id, workspace_id: 'w1', agent, ...extra });
/** A session this panel asked for: startSession, then the helper's started. */
const start = (rig: ReturnType<typeof makeRig>, id: string, agent = 'claude') => {
  rig.client.startSession({ workspace_id: 'w1', agent, cols: 80, rows: 24, mcp: { port: 1, token: 't' }, account_folders: [], });
  rig.helper({ type: 'started', session_id: id, workspace_id: 'w1', agent });
};
/** A session started by someone else (another panel): only the helper's started. */
const startOutside = (rig: ReturnType<typeof makeRig>, id: string) => {
  rig.helper({ type: 'started', session_id: id, workspace_id: 'w1', agent: 'claude' });
};
const output = (rig: ReturnType<typeof makeRig>, id: string, s: string) =>
  rig.helper({ type: 'event', session_id: id, event: 'pty_output', data: b64(s) });

describe('TerminalClient with several sessions', () => {
  let rig: ReturnType<typeof makeRig>;
  beforeEach(() => {
    rig = makeRig();
  });

  it('keeps each started session apart and shows the one the user started last', () => {
    start(rig, 's1');
    start(rig, 's2', 'codex');
    const snap = rig.client.getSnapshot();
    expect(snap.sessions.map((s) => s.session_id)).toEqual(['s1', 's2']);
    expect(snap.session?.session_id).toBe('s2');
    expect(snap.selectedSessionId).toBe('s2');
  });

  it('sends input, resize and stop to the shown session only', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.client.selectSession('s1');
    rig.client.sendInput('ls\r');
    rig.client.sendResize(100, 30);
    rig.client.stopSession();
    expect(rig.sent('input')).toEqual([{ type: 'input', session_id: 's1', data: 'ls\r' }]);
    expect(rig.sent('resize')).toEqual([{ type: 'resize', session_id: 's1', cols: 100, rows: 30 }]);
    expect(rig.sent('stop')).toEqual([{ type: 'stop', session_id: 's1' }]);
  });

  it('sends input to a named session even when another is shown, and to none that is not running', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.client.sendInput('x', 's1');
    rig.client.sendInput('y', 'nope');
    expect(rig.sent('input')).toEqual([{ type: 'input', session_id: 's1', data: 'x' }]);
  });

  it('writes only the shown session live and replays the right output on switching', () => {
    start(rig, 's1');
    start(rig, 's2');
    output(rig, 's2', 'two-a');
    output(rig, 's1', 'one-a');
    output(rig, 's2', 'two-b');
    expect(rig.out.map((o) => o.text)).toEqual(['two-a', 'two-b']);

    rig.client.selectSession('s1');
    expect(rig.out.at(-1)).toEqual({ text: 'one-a', source: 'reset' });
    output(rig, 's1', 'one-b');
    expect(rig.out.at(-1)).toEqual({ text: 'one-b', source: 'event' });

    rig.client.selectSession('s2');
    expect(rig.out.at(-1)).toEqual({ text: 'two-atwo-b', source: 'reset' });
  });

  it('clears the terminal when the session switched to has no output yet', () => {
    start(rig, 's1');
    output(rig, 's1', 'something');
    start(rig, 's2');
    expect(rig.out.at(-1)).toEqual({ text: '', source: 'reset' });
  });

  it('ignores output of a session it does not know', () => {
    start(rig, 's1');
    output(rig, 'ghost', 'boo');
    expect(rig.out).toEqual([]);
  });

  it('keeps activity per session, and the combined activity is busy while any session is busy', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.helper({ type: 'activity', session_id: 's1', state: 'idle' });
    expect(rig.client.getSnapshot().sessions.map((s) => s.activity)).toEqual(['idle', 'busy']);
    expect(rig.client.getSnapshot().activity).toBe('busy');
    rig.helper({ type: 'activity', session_id: 's2', state: 'idle' });
    expect(rig.client.getSnapshot().activity).toBe('idle');
  });

  it('turns an exit into an ended tab that keeps its output, and shows the next session when that one was not shown', () => {
    start(rig, 's1');
    start(rig, 's2');
    output(rig, 's2', 'bye');
    rig.helper({ type: 'exit', session_id: 's1', code: 0 });
    let snap = rig.client.getSnapshot();
    expect(snap.sessions.map((s) => s.session_id)).toEqual(['s2']);
    expect(snap.endedSessions.map((s) => s.session_id)).toEqual(['s1']);
    expect(snap.selectedSessionId).toBe('s2');
    expect(snap.exited).toBeNull();

    rig.helper({ type: 'exit', session_id: 's2', code: 2 });
    snap = rig.client.getSnapshot();
    expect(snap.selectedSessionId).toBe('s2');
    expect(snap.exited).toMatchObject({ session_id: 's2', code: 2 });
    expect(snap.session).toBeNull();
    // Its output is still there for a later look.
    rig.client.selectSession('s1');
    rig.client.selectSession('s2');
    expect(rig.out.at(-1)).toEqual({ text: 'bye', source: 'reset' });
  });

  it('closes an ended tab and moves to a running session', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.helper({ type: 'exit', session_id: 's2', code: 0 });
    rig.client.dismissEnded('s2');
    expect(rig.client.getSnapshot().endedSessions).toEqual([]);
    expect(rig.client.getSnapshot().selectedSessionId).toBe('s1');
    rig.client.dismissEnded('s1');
    expect(rig.client.getSnapshot().sessions).toHaveLength(1);
  });

  it('removes the ended tab a resume replaces when the new session starts', () => {
    start(rig, 's1');
    rig.helper({ type: 'exit', session_id: 's1', code: 0 });
    rig.helper({ type: 'workspaces', workspaces: [{ workspace_id: 'w1', mode: 'developer', name: 'p', last_used: '' }], done: true });
    rig.client.startSession({ workspace_id: 'w1', agent: 'claude', cols: 80, rows: 24, mcp: { port: 1, token: 't' }, account_folders: [], resume: true });
    start(rig, 's3');
    const snap = rig.client.getSnapshot();
    expect(snap.endedSessions).toEqual([]);
    expect(snap.selectedSessionId).toBe('s3');
  });

  it('starts another session while one runs, up to the helper cap', () => {
    for (let i = 1; i <= MAX_HELPER_SESSIONS; i += 1) start(rig, `s${i}`);
    rig.client.startSession({ workspace_id: 'w1', agent: 'claude', cols: 80, rows: 24, mcp: { port: 1, token: 't' }, account_folders: [], });
    expect(rig.sent('start')).toHaveLength(MAX_HELPER_SESSIONS);
    expect(rig.client.getSnapshot().lastError).toBeTruthy();
    expect(rig.client.getSnapshot().starting).toBeFalsy();
  });

  it('keeps a started session when a second start is asked for', () => {
    start(rig, 's1');
    rig.client.startSession({ workspace_id: 'w1', agent: 'claude', cols: 80, rows: 24, mcp: { port: 1, token: 't' }, account_folders: [], });
    expect(rig.sent('start')).toHaveLength(2);
    expect(rig.client.getSnapshot().starting).toBe(true);
    startOutside(rig, 's2');
    expect(rig.client.getSnapshot().starting).toBe(false);
    expect(rig.client.getSnapshot().sessions).toHaveLength(2);
  });

  it('does not take the screen when an outside session starts', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.client.selectSession('s1');
    startOutside(rig, 's3');
    expect(rig.client.getSnapshot().selectedSessionId).toBe('s1');
    expect(rig.client.getSnapshot().session?.session_id).toBe('s3');
  });

  it('adopts the sessions of a hello and a status, asks for each one’s replay once, and shows the latest', () => {
    rig.helper({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [], session: info('s2'), sessions: [info('s1'), info('s2')] });
    expect(rig.client.getSnapshot().sessions.map((s) => s.session_id)).toEqual(['s1', 's2']);
    expect(rig.client.getSnapshot().selectedSessionId).toBe('s2');
    expect(rig.sent('replay')).toEqual([{ type: 'replay', session_id: 's1' }, { type: 'replay', session_id: 's2' }]);
    rig.emit({ kind: 'status', state: 'connected', session: info('s2'), sessions: [info('s1'), info('s2')] });
    expect(rig.sent('replay')).toHaveLength(2);
  });

  it('works with an older helper that sends only hello.session', () => {
    rig.helper({ type: 'hello', version: '0.1.2', os: 'darwin', agents: [], session: info('only') });
    expect(rig.client.getSnapshot().sessions.map((s) => s.session_id)).toEqual(['only']);
    expect(rig.client.getSnapshot().session?.session_id).toBe('only');
  });

  it('keeps each session’s replay in its own buffer, dropping live output that came before it', () => {
    rig.helper({ type: 'hello', version: '0.1.3', os: 'darwin', agents: [], sessions: [info('s1'), info('s2')] });
    output(rig, 's1', 'LIVE-BEFORE');
    rig.helper({ type: 'replay', session_id: 's1', data: b64('hist1-'), seq: 0, done: false });
    rig.helper({ type: 'replay', session_id: 's1', data: b64('more1'), seq: 1, done: true });
    rig.helper({ type: 'replay', session_id: 's2', data: b64('hist2'), seq: 0, done: true });
    // s2 is shown: its replay is written, s1's waits in its buffer.
    expect(rig.out.map((o) => o.text)).toEqual(['hist2']);
    rig.client.selectSession('s1');
    expect(rig.out.at(-1)).toEqual({ text: 'hist1-more1', source: 'reset' });
  });

  it('drops sessions that vanish from a status, and shows the stored ended record as an ended tab', () => {
    start(rig, 's1');
    rig.emit({ kind: 'status', state: 'disconnected', session: null, sessions: [], ended: { workspace_id: 'w1', agent: 'claude', ended_at: 'x', reason: 'helper_disconnected' } });
    const snap = rig.client.getSnapshot();
    expect(snap.sessions).toEqual([]);
    expect(snap.exited).toMatchObject({ session_id: 's1', reason: 'helper_disconnected' });
  });

  it('marks the session whose browser call is held, and clears it on resume or exit', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.helper({ type: 'browser_waiting', session_id: 's1', request_id: 'r1', tool: 'click' });
    expect(rig.client.getSnapshot().waitingSessionIds).toEqual(['s1']);
    expect(rig.client.getSnapshot().browserWaiting).toBe(true);
    rig.helper({ type: 'browser_resumed', session_id: 's1', request_id: 'r1' });
    expect(rig.client.getSnapshot().waitingSessionIds).toEqual([]);
    rig.helper({ type: 'browser_waiting', session_id: 's2', request_id: 'r2', tool: 'click' });
    rig.helper({ type: 'exit', session_id: 's2', code: 0 });
    expect(rig.client.getSnapshot().browserWaiting).toBe(false);
  });

  it('keeps limits per session and forgets them with the session', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.helper({ type: 'limits', session_id: 's1', windows: [{ window: '5h', used_percent: 70 }] });
    rig.helper({ type: 'limits', session_id: 'ghost', windows: [{ window: '5h', used_percent: 1 }] });
    expect(rig.client.getSnapshot().limits).toEqual({ s1: [{ window: '5h', used_percent: 70 }] });
    rig.helper({ type: 'limits', session_id: 's1', windows: [] });
    expect(rig.client.getSnapshot().limits).toEqual({});
    rig.helper({ type: 'limits', session_id: 's2', windows: [{ window: 'weekly', used_percent: 10 }] });
    rig.helper({ type: 'exit', session_id: 's2', code: 0 });
    expect(rig.client.getSnapshot().limits).toEqual({});
  });

  it('keeps the task of each session', () => {
    start(rig, 's1');
    start(rig, 's2');
    rig.helper({ type: 'task_changed', session_id: 's1', task_id: 't1', title: 'one', status: 'running' });
    expect(rig.client.getSnapshot().task).toBeNull();
    rig.client.selectSession('s1');
    expect(rig.client.getSnapshot().task).toMatchObject({ task_id: 't1', title: 'one' });
  });

  it('caps the ended tabs, dropping the oldest', () => {
    for (let i = 0; i <= MAX_ENDED_SESSIONS; i += 1) {
      start(rig, `e${i}`);
      rig.helper({ type: 'exit', session_id: `e${i}`, code: 0 });
    }
    const ids = rig.client.getSnapshot().endedSessions.map((s) => s.session_id);
    expect(ids).toHaveLength(MAX_ENDED_SESSIONS);
    expect(ids[0]).toBe('e1');
  });
});

describe('TerminalClient photos', () => {
  it('sends attach_image and resolves with the path the helper returns, and rejects with its reason', async () => {
    const rig = makeRig();
    start(rig, 's1');
    const pending = rig.client.attachImage('s1', 'image/png', 'AAAA');
    const [req] = rig.sent('attach_image') as Array<Extract<ExtToHelperMessage, { type: 'attach_image' }>>;
    expect(req).toMatchObject({ session_id: 's1', mime: 'image/png', data_base64: 'AAAA' });
    rig.helper({ type: 'image_attached', request_id: req!.request_id, path: '/tmp/s1/photo.png' });
    await expect(pending).resolves.toBe('/tmp/s1/photo.png');

    const failing = rig.client.attachImage('s1', 'image/png', 'AAAA');
    const second = rig.sent('attach_image')[1] as Extract<ExtToHelperMessage, { type: 'attach_image' }>;
    rig.helper({ type: 'error', code: 'attach_refused', message: 'no', request_id: second.request_id, reason: '사진을 저장하지 못했습니다' });
    await expect(failing).rejects.toThrow('사진을 저장하지 못했습니다');
    expect(rig.client.getSnapshot().lastError).toBeUndefined();
  });

  it('sends remove_image and resolves on image_removed', async () => {
    const rig = makeRig();
    start(rig, 's1');
    const pending = rig.client.removeImage('s1', '/tmp/s1/photo.png');
    const [req] = rig.sent('remove_image') as Array<Extract<ExtToHelperMessage, { type: 'remove_image' }>>;
    rig.helper({ type: 'image_removed', request_id: req!.request_id });
    await expect(pending).resolves.toBeUndefined();
  });
});

describe('SessionBuffers', () => {
  it('keeps the newest output within the limit, dropping whole old chunks', () => {
    const buffers = new SessionBuffers(10);
    buffers.append('a', new TextEncoder().encode('aaaaaa'));
    buffers.append('a', new TextEncoder().encode('bbbbbb'));
    expect(text(buffers.read('a'))).toBe('bbbbbb');
    buffers.append('a', new TextEncoder().encode('cc'));
    expect(text(buffers.read('a'))).toBe('bbbbbbcc');
  });

  it('keeps only the tail of one chunk larger than the limit', () => {
    const buffers = new SessionBuffers(4);
    buffers.append('a', new TextEncoder().encode('0123456789'));
    expect(text(buffers.read('a'))).toBe('6789');
  });

  it('keeps sessions apart and forgets a dropped one', () => {
    const buffers = new SessionBuffers();
    buffers.append('a', new TextEncoder().encode('x'));
    buffers.replace('b', new TextEncoder().encode('y'));
    buffers.drop('a');
    expect(buffers.has('a')).toBe(false);
    expect(text(buffers.read('a'))).toBe('');
    expect(text(buffers.read('b'))).toBe('y');
  });

});

describe('TerminalClient audit by session', () => {
    it('tags an audit event with the calling session and its workspace, not the shown one', () => {
    const rig = makeRig();
    start(rig, 's1');
    rig.helper({ type: 'started', session_id: 's2', workspace_id: 'w2', agent: 'codex' });
    rig.client.selectSession('s2');
    rig.client.auditPersonal({ action: 'fill_personal', field_id: 'f', site: 'https://x.test' }, 's1');
    rig.client.audit({ type: 'audit', action: 'risky_action' }, 's1');
    const events = rig.posted.flatMap((m) => (m.kind === 'audit' ? [m.event] : []));
    expect(events.map((e) => [e.action, e.session_id, e.workspace_id])).toEqual([
      ['fill_personal', 's1', 'w1'],
      ['risky_action', 's1', 'w1'],
    ]);
  });

  it('gives an audit event no session ids when its caller is no running session or is an external client', () => {
    const rig = makeRig();
    start(rig, 's1');
    rig.client.audit({ type: 'audit', action: 'a' }, 'gone');
    rig.client.audit({ type: 'audit', action: 'b' }, null);
    const events = rig.posted.flatMap((m) => (m.kind === 'audit' ? [m.event] : []));
    expect(events.every((e) => e.session_id === undefined && e.workspace_id === undefined)).toBe(true);
    expect(events).toHaveLength(2);
  });
});
