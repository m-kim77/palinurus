import { describe, expect, it, vi } from 'vitest';
import { allowingConfirm, allowingUpload, newSessionAllowance, type RiskyOutcome } from '../../src/lib/agent/allow';
import type { Decision } from '../../src/lib/autoallow/rules';
import { riskyAuditEvent } from '../../src/lib/bridge/risky-audit';
import { assistantSessionActive, confirmRiskyInForce, endedTerminalSession } from '../../src/lib/bridge/terminal-mode';
import type { RunningSessionInfo, WorkspaceInfo } from '../../src/lib/native/protocol';

const session = { session_id: 's1', workspace_id: 'w1' } as RunningSessionInfo;
const workspace = (mode: WorkspaceInfo['mode']) => ({ workspace_id: 'w1', mode }) as WorkspaceInfo;
const terminalWith = (mode: WorkspaceInfo['mode'], running = true) => ({ session: running ? session : null, workspaces: [workspace(mode)] });

describe('confirmRiskyInForce', () => {
  it('stays required while an assistant session runs, even when the setting is off', () => {
    expect(confirmRiskyInForce(false, terminalWith('assistant'))).toBe(true);
    expect(assistantSessionActive(terminalWith('assistant'))).toBe(true);
  });

  it('follows the setting for a developer session, no session, and an exited assistant session', () => {
    expect(confirmRiskyInForce(false, terminalWith('developer'))).toBe(false);
    expect(confirmRiskyInForce(false, undefined)).toBe(false);
    expect(confirmRiskyInForce(false, terminalWith('assistant', false))).toBe(false);
    expect(confirmRiskyInForce(true, terminalWith('developer'))).toBe(true);
    expect(confirmRiskyInForce(undefined, undefined)).toBe(true);
  });

  it('stays required while a session runs and its workspace mode cannot be determined', () => {
    const unknown = { session, workspaces: [] as WorkspaceInfo[] };
    const other = { session, workspaces: [{ workspace_id: 'other', mode: 'developer' } as WorkspaceInfo] };
    expect(confirmRiskyInForce(false, unknown)).toBe(true);
    expect(confirmRiskyInForce(false, other)).toBe(true);
    expect(assistantSessionActive(unknown)).toBe(true);
  });

  it('stays required for a terminal call that arrives before the panel knows which session runs', () => {
    expect(confirmRiskyInForce(false, terminalWith('assistant', false), 's1')).toBe(true);
    expect(confirmRiskyInForce(false, undefined, 's1')).toBe(true);
    expect(confirmRiskyInForce(false, terminalWith('developer'), 'another-session')).toBe(true);
  });

  it('follows the setting for a call from the known developer session', () => {
    expect(confirmRiskyInForce(false, terminalWith('developer'), 's1')).toBe(false);
  });
});

describe('endedTerminalSession', () => {
  it('names the session that went away, and nothing while the same one runs or none ran', () => {
    expect(endedTerminalSession('s1', undefined)).toBe('s1');
    expect(endedTerminalSession('s1', 's2')).toBe('s1');
    expect(endedTerminalSession('s1', 's1')).toBeUndefined();
    expect(endedTerminalSession(undefined, 's1')).toBeUndefined();
  });
});

const allowAuto = (decision: Decision) => {
  const record = vi.fn<(o: RiskyOutcome) => void>();
  return { record, hook: { by: 'Claude Code', check: async () => decision, record } };
};
const detail = { url: 'https://shop.example.com/cart?id=9', sensitive: false };

describe('risky action audit', () => {
  it('records an approval with kind and site origin only', async () => {
    const { record, hook } = allowAuto({ allow: false, reason: 'kind' });
    const confirm = allowingConfirm(vi.fn(async () => 'once' as const), newSessionAllowance(), {}, hook);
    await confirm('Pay $900 now', 'click', 'shop.example.com', detail);
    expect(record).toHaveBeenCalledTimes(1);
    const event = riskyAuditEvent(record.mock.calls[0][0], 'Claude Code');
    expect(event).toEqual({ type: 'audit', action: 'risky_action', details: { decision: 'approved', kind: 'click', client: 'Claude Code', site: 'https://shop.example.com' } });
    expect(JSON.stringify(event)).not.toMatch(/Pay|900|cart/);
  });

  it('records a denial', async () => {
    const { record, hook } = allowAuto({ allow: false, reason: 'kind' });
    const confirm = allowingConfirm(vi.fn(async () => 'deny' as const), newSessionAllowance(), {}, hook);
    await confirm('Delete account', 'click', 'a.com', { sensitive: false });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toEqual({ decision: 'denied', kind: 'click', site: 'https://a.com' });
  });

  it('records an auto-allow with the level and kind, not the button text', async () => {
    const { record, hook } = allowAuto({ allow: true, level: 'balanced' as never, category: 'send' as never });
    const ask = vi.fn(async () => 'once' as const);
    const confirm = allowingConfirm(ask, newSessionAllowance(), {}, hook);
    await confirm('Send message to Bob', 'click', 'a.com', detail);
    expect(ask).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    const event = riskyAuditEvent(record.mock.calls[0][0], 'Claude Code');
    expect(event.details).toEqual({ decision: 'auto_allowed', kind: 'click', client: 'Claude Code', site: 'https://shop.example.com', rule: 'balanced:send' });
    expect(JSON.stringify(event)).not.toContain('Bob');
  });

  it('names a user rule only as user_rule', async () => {
    const rule = { text: 'Send to Bob', site: 'https://a.com', effect: 'allow' } as never;
    const { record, hook } = allowAuto({ allow: true, level: 'balanced' as never, category: 'send' as never, rule });
    await allowingConfirm(vi.fn(), newSessionAllowance(), {}, hook)('Send to Bob', 'click', 'a.com', detail);
    expect(record.mock.calls[0][0].rule).toBe('user_rule');
  });

  it('records an upload decision too', async () => {
    const { record, hook } = allowAuto({ allow: false, reason: 'kind' });
    await allowingUpload(async () => true, hook)('upload secret.pdf', 'a.com', { url: 'https://a.com/x' });
    expect(record.mock.calls[0][0]).toEqual({ decision: 'approved', kind: 'upload', site: 'https://a.com' });
  });

  it('does not fail the press when recording throws', async () => {
    const hook = { by: 'x', check: async () => ({ allow: false, reason: 'kind' }) as Decision, record: () => { throw new Error('boom'); } };
    const answer = await allowingConfirm(vi.fn(async () => 'once' as const), newSessionAllowance(), {}, hook)('OK', 'click', 'a.com', detail);
    expect(answer).toMatchObject({ ok: true });
  });
});
