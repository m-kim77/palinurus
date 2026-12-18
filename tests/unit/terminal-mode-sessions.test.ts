import { describe, expect, it } from 'vitest';
import { assistantSessionActive, confirmRiskyInForce, endedTerminalSessions, personalSessionIds } from '../../src/lib/bridge/terminal-mode';
import type { RunningSessionInfo, WorkspaceInfo } from '../../src/lib/native/protocol';

const run = (id: string, ws: string) => ({ session_id: id, workspace_id: ws, agent: 'claude' }) as RunningSessionInfo;
const ws = (id: string, mode: WorkspaceInfo['mode']) => ({ workspace_id: id, mode, name: id, last_used: '' }) as WorkspaceInfo;

// Assistant session `a` is older; developer session `d` is the latest started.
const assistantOlder = { session: run('d', 'wd'), sessions: [run('a', 'wa'), run('d', 'wd')], workspaces: [ws('wa', 'assistant'), ws('wd', 'developer')] };
// Developer session `d` is older; assistant session `a` is the latest.
const developerOlder = { session: run('a', 'wa'), sessions: [run('d', 'wd'), run('a', 'wa')], workspaces: [ws('wa', 'assistant'), ws('wd', 'developer')] };
const onlyDevelopers = { session: run('d2', 'wd'), sessions: [run('d1', 'wd'), run('d2', 'wd')], workspaces: [ws('wd', 'developer')] };

describe('risky-click confirmation with several sessions', () => {
  it('is forced for an external call while an older session is an assistant one', () => {
    expect(assistantSessionActive(assistantOlder)).toBe(true);
    expect(confirmRiskyInForce(false, assistantOlder)).toBe(true);
    expect(confirmRiskyInForce(false, assistantOlder, undefined)).toBe(true);
  });

  it('follows the setting when every running session is a developer one', () => {
    expect(assistantSessionActive(onlyDevelopers)).toBe(false);
    expect(confirmRiskyInForce(false, onlyDevelopers)).toBe(false);
  });

  it('does not treat a call from an older developer session as unknown', () => {
    const developersOnly = { ...onlyDevelopers };
    expect(confirmRiskyInForce(false, developersOnly, 'd1')).toBe(false);
    expect(confirmRiskyInForce(false, developersOnly, 'd2')).toBe(false);
  });

  it('is still forced by a running assistant session when the call is from an older developer one', () => {
    expect(confirmRiskyInForce(false, developerOlder, 'd')).toBe(true);
  });

  it('is forced for a session id nobody running has', () => {
    expect(confirmRiskyInForce(false, onlyDevelopers, 'ghost')).toBe(true);
  });

  it('counts an unknown workspace as assistant, for any running session', () => {
    expect(assistantSessionActive({ session: run('x', 'gone'), sessions: [run('d1', 'wd'), run('x', 'gone')], workspaces: [ws('wd', 'developer')] })).toBe(true);
  });

  it('still works with a view that has only `session`', () => {
    expect(assistantSessionActive({ session: run('a', 'wa'), workspaces: [ws('wa', 'assistant')] })).toBe(true);
    expect(confirmRiskyInForce(false, { session: run('d', 'wd'), workspaces: [ws('wd', 'developer')] }, 'd')).toBe(false);
  });
});

describe('personal access with several sessions', () => {
  it('gives every running assistant (or allowed) session its own personal access, and no one else', () => {
    const terminal = { session: run('c', 'wc'), sessions: [run('a', 'wa'), run('d', 'wd'), run('c', 'wc')], workspaces: [ws('wa', 'assistant'), ws('wd', 'developer'), ws('wc', 'developer')] };
    expect(personalSessionIds(terminal, { enabled: true })).toEqual(['a']);
    expect(personalSessionIds(terminal, { enabled: true, personalWorkspaces: ['wc'] })).toEqual(['a', 'c']);
    expect(personalSessionIds(terminal, { enabled: false })).toEqual([]);
    expect(personalSessionIds({ ...terminal, workspaces: [] }, { enabled: true })).toEqual([]);
  });
});

describe('ended sessions', () => {
  it('detects each ended session by its id, whichever one is the latest', () => {
    expect(endedTerminalSessions(['a', 'b'], ['b'])).toEqual(['a']);
    expect(endedTerminalSessions(['a', 'b'], ['a'])).toEqual(['b']);
    expect(endedTerminalSessions(['a', 'b'], ['a', 'b', 'c'])).toEqual([]);
    expect(endedTerminalSessions(['a', 'b'], [])).toEqual(['a', 'b']);
    expect(endedTerminalSessions([], ['a'])).toEqual([]);
  });
});
