import { describe, expect, it } from 'vitest';
import { confirmRiskyInForce, personalSessionIds } from '../../src/lib/bridge/terminal-mode';
import { TerminalIdBindings, verifyTerminalClaim } from '../../src/lib/bridge/terminal-binding';

describe('TerminalIdBindings', () => {
  it('lets the first lane keep the id it claims, again and again', () => {
    const b = new TerminalIdBindings();
    expect(b.claim('A', 'sB').ok).toBe(true);
    expect(b.claim('A', 'sB').ok).toBe(true);
  });

  it('refuses a second lane naming an id another lane claimed first', () => {
    const b = new TerminalIdBindings();
    expect(b.claim('B', 'sB').ok).toBe(true);
    expect(b.claim('A', 'sB').ok).toBe(false);
    // The refusal changes nothing: B still holds it, and A may claim its own.
    expect(b.claim('B', 'sB').ok).toBe(true);
    expect(b.claim('A', 'sA').ok).toBe(true);
  });

  it('refuses a lane that switches to another id', () => {
    const b = new TerminalIdBindings();
    expect(b.claim('A', 'sA').ok).toBe(true);
    expect(b.claim('A', 'sB').ok).toBe(false);
  });

  it('frees the id when its lane ends', () => {
    const b = new TerminalIdBindings();
    b.claim('B', 'sB');
    expect(b.claim('A', 'sB').ok).toBe(false);
    b.releaseLane('B');
    expect(b.claim('A', 'sB').ok).toBe(true);
  });

  it('frees the id and the lane when the terminal session ends', () => {
    const b = new TerminalIdBindings();
    b.claim('B', 'sB');
    b.releaseSession('sB');
    expect(b.claim('A', 'sB').ok).toBe(true);
    expect(b.claim('B', 'sC').ok).toBe(true);
  });
});

describe('verifyTerminalClaim: a spoofed session id', () => {
  const workspace = (id: string, mode: 'assistant' | 'developer') => ({ id, mode }) as never;
  const running = (id: string, workspace_id: string) => ({ session_id: id, workspace_id, agent: 'claude' });
  const terminal = {
    session: running('sB', 'wB'),
    sessions: [running('sA', 'wA'), running('sB', 'wB')],
    workspaces: [workspace('wA', 'developer'), workspace('wB', 'assistant')],
  };
  const own = ['sA', 'sB'];

  it('gives the lane that claimed first its session, and takes personal access and the unforced confirm from a second lane', () => {
    const b = new TerminalIdBindings();
    expect(verifyTerminalClaim(b, 'laneB', 'sB', own)).toEqual({ sessionId: 'sB', confirmId: 'sB' });
    const spoof = verifyTerminalClaim(b, 'laneA', 'sB', own);
    expect(spoof.sessionId).toBeUndefined();
    expect(spoof.refused).toBeTruthy();
    // No session id: personal access is off, and the risky click is asked about.
    expect(personalSessionIds(terminal, { enabled: true, personalWorkspaces: ['wB'] }).includes(spoof.sessionId ?? '')).toBe(false);
    expect(confirmRiskyInForce(false, { ...terminal, workspaces: [workspace('wA', 'developer'), workspace('wB', 'developer')] }, spoof.confirmId)).toBe(true);
  });

  it('refuses a lane switching ids, and frees an id when its lane has ended', () => {
    const b = new TerminalIdBindings();
    verifyTerminalClaim(b, 'laneA', 'sA', own);
    expect(verifyTerminalClaim(b, 'laneA', 'sB', own).refused).toBeTruthy();
    verifyTerminalClaim(b, 'laneB', 'sB', own);
    expect(verifyTerminalClaim(b, 'laneA', 'sB', own).refused).toBeTruthy();
    b.releaseLane('laneB');
    expect(verifyTerminalClaim(b, 'laneC', 'sB', own)).toEqual({ sessionId: 'sB', confirmId: 'sB' });
  });

  it('leaves a call without a claim, or with an id no terminal session has, as it was', () => {
    const b = new TerminalIdBindings();
    expect(verifyTerminalClaim(b, 'laneA', undefined, own)).toEqual({ sessionId: undefined, confirmId: undefined });
    expect(verifyTerminalClaim(b, 'laneA', 'zzz', own)).toEqual({ sessionId: 'zzz', confirmId: 'zzz' });
  });

  it('refuses an own-session id from a call with no lane', () => {
    expect(verifyTerminalClaim(new TerminalIdBindings(), undefined, 'sA', own).refused).toBeTruthy();
  });
});
