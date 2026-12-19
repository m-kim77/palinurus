import { describe, expect, it } from 'vitest';
import { confirmRiskyInForce, personalSessionIds } from '../../src/lib/bridge/terminal-mode';
import { REFUSED_SESSION_ID, verifyTerminalClaim } from '../../src/lib/bridge/terminal-binding';

describe('verifyTerminalClaim: a spoofed session id', () => {
  const workspace = (id: string, mode: 'assistant' | 'developer') => ({ id, mode }) as never;
  const running = (id: string, workspace_id: string) => ({ session_id: id, workspace_id, agent: 'claude' });
  const terminal = {
    session: running('sB', 'wB'),
    sessions: [running('sA', 'wA'), running('sB', 'wB')],
    workspaces: [workspace('wA', 'developer'), workspace('wB', 'assistant')],
  };
  const own = ['sA', 'sB'];

  it('gives a lane the session it proved, and nothing for another own session it only names', () => {
    expect(verifyTerminalClaim('sB', 'sB', own)).toEqual({ sessionId: 'sB', confirmId: 'sB' });
    const spoof = verifyTerminalClaim('sA', 'sB', own);
    expect(spoof.sessionId).toBeUndefined();
    expect(spoof.confirmId).toBe(REFUSED_SESSION_ID);
    expect(spoof.refused).toMatch(/another terminal session/);
  });

  it('takes personal access and the unforced confirm from a lane with no proof', () => {
    const spoof = verifyTerminalClaim(undefined, 'sB', own);
    expect(spoof.refused).toMatch(/no proof/);
    expect(personalSessionIds(terminal, { enabled: true, personalWorkspaces: ['wB'] }).includes(spoof.sessionId ?? '')).toBe(false);
    expect(confirmRiskyInForce(false, { ...terminal, workspaces: [workspace('wA', 'developer'), workspace('wB', 'developer')] }, spoof.confirmId)).toBe(true);
  });

  it('lets two lanes with proofs for the same session both speak for it (an MCP server that restarted)', () => {
    expect(verifyTerminalClaim('sB', 'sB', own).refused).toBeUndefined();
    expect(verifyTerminalClaim('sB', 'sB', own).refused).toBeUndefined();
  });

  it('never keeps an unproven id, even one the panel does not know (yet)', () => {
    expect(verifyTerminalClaim(undefined, undefined, own)).toEqual({});
    // Not one of ours, or not known yet: no session id for records or audit, only an unknown id to confirm.
    expect(verifyTerminalClaim(undefined, 'zzz', own)).toEqual({ confirmId: 'zzz' });
    expect(verifyTerminalClaim(undefined, 'zzz', [])).toEqual({ confirmId: 'zzz' });
    // A proof for a session the panel no longer runs does not make a claim.
    expect(verifyTerminalClaim('sGone', undefined, own)).toEqual({});
  });
});
