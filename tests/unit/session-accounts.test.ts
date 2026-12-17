import { describe, expect, it } from 'vitest';
import type { RunningSessionInfo } from '../../src/lib/native/protocol';
import { assignAccounts, openSessionsOf } from '../../src/sidepanel/sessions/session-accounts';

const s = (id: string, agent = 'codex'): RunningSessionInfo => ({ session_id: id, workspace_id: 'w', agent });

describe('assignAccounts', () => {
  it('gives sessions the panel did not start the default account of their CLI', () => {
    const { map } = assignAccounts(new Map(), [s('a'), s('b', 'claude')]);
    expect([...map]).toEqual([['a', 'default:codex'], ['b', 'default:claude']]);
  });

  it('gives the new session of the started CLI the account the start was for, once', () => {
    const pending = { accountId: 'codex2', agent: 'codex', known: new Set(['a']) };
    const first = assignAccounts(new Map([['a', 'default:codex']]), [s('a'), s('b')], pending);
    expect(first.map.get('b')).toBe('codex2');
    expect(first.map.get('a')).toBe('default:codex');
    expect(first.pending).toBeUndefined();
    const next = assignAccounts(first.map, [s('a'), s('b'), s('c')], first.pending);
    expect(next.map.get('c')).toBe('default:codex');
  });

  it('does not give the account to a session of another CLI, and keeps waiting', () => {
    const pending = { accountId: 'codex2', agent: 'codex', known: new Set<string>() };
    const r = assignAccounts(new Map(), [s('x', 'claude')], pending);
    expect(r.map.get('x')).toBe('default:claude');
    expect(r.pending).toEqual(pending);
  });

  it('returns the same map when nothing is new', () => {
    const map = new Map([['a', 'default:codex']]);
    expect(assignAccounts(map, [s('a')]).map).toBe(map);
  });
});

describe('openSessionsOf', () => {
  it('counts a session on its account, the default one when unknown', () => {
    expect(openSessionsOf([s('a'), s('b')], new Map([['b', 'codex2']]))).toEqual([
      { kind: 'cli', accountId: 'default:codex' },
      { kind: 'cli', accountId: 'codex2' },
    ]);
  });
});
