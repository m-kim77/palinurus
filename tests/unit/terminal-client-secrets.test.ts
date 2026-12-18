import { afterEach, describe, expect, it, vi } from 'vitest';
import { terminalSecrets } from '../../src/lib/bridge/terminal-secrets';
import type { HelperToExtMessage, PanelToSwMessage, SwToPanelMessage } from '../../src/lib/native/protocol';
import { TerminalClient } from '../../src/sidepanel/terminal';

const SECRET_1 = 'ab'.repeat(32);
const SECRET_2 = 'cd'.repeat(32);

function makeRig() {
  const listeners = new Set<(m: SwToPanelMessage) => void>();
  const port = {
    name: 'terminal',
    postMessage: (_m: PanelToSwMessage) => undefined,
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
  return { client, emit, helper };
}

afterEach(() => terminalSecrets.clear());

describe('TerminalClient keeps the proof secrets of the sessions it started, in memory', () => {
  it('learns the secret from started and drops it when the session ends', () => {
    const rig = makeRig();
    rig.helper({ type: 'started', session_id: 's1', workspace_id: 'w', agent: 'claude', session_secret: SECRET_1 });
    expect(terminalSecrets.has('s1')).toBe(true);
    rig.helper({ type: 'exit', session_id: 's1', code: 0 });
    expect(terminalSecrets.has('s1')).toBe(false);
  });

  it('keeps no secret for a session that started without one', () => {
    const rig = makeRig();
    rig.helper({ type: 'started', session_id: 's1', workspace_id: 'w', agent: 'claude' });
    expect(terminalSecrets.has('s1')).toBe(false);
  });

  it('learns the secrets of running sessions from a status hello, and keeps them out of the snapshot', () => {
    const rig = makeRig();
    const sessions = [
      { session_id: 's1', workspace_id: 'w', agent: 'claude' },
      { session_id: 's2', workspace_id: 'w', agent: 'codex' },
    ];
    rig.emit({
      kind: 'status',
      state: 'connected',
      session: sessions[1],
      sessions,
      hello: { type: 'hello', version: '1', os: 'darwin', agents: [], sessions, session_secrets: { s1: SECRET_1, s2: SECRET_2, other: SECRET_1 } },
    } as SwToPanelMessage);
    expect(terminalSecrets.has('s1')).toBe(true);
    expect(terminalSecrets.has('s2')).toBe(true);
    // A secret for a session this panel does not know is not kept.
    expect(terminalSecrets.has('other')).toBe(false);
    expect(JSON.stringify(rig.client.getSnapshot())).not.toContain(SECRET_1);
    expect(rig.client.getSnapshot().hello?.session_secrets).toBeUndefined();
  });

  it('drops the secrets of sessions the helper no longer lists', () => {
    const rig = makeRig();
    rig.helper({ type: 'started', session_id: 's1', workspace_id: 'w', agent: 'claude', session_secret: SECRET_1 });
    rig.emit({ kind: 'status', state: 'connected', session: null, sessions: [] } as SwToPanelMessage);
    expect(terminalSecrets.has('s1')).toBe(false);
  });
});
