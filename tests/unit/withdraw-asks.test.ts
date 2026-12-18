import { describe, expect, it, vi } from 'vitest';
import { withdrawAsks } from '../../src/sidepanel/withdraw-asks';

const none = { pending: null, identityPending: null, unlockPending: null, captchaPending: null, paused: null };

describe('withdrawAsks', () => {
  it('denies approvals, declines unlock and CAPTCHA, resumes a tool pause', () => {
    const ask = vi.fn();
    const identity = vi.fn();
    const unlock = vi.fn();
    const skip = vi.fn();
    const resume = vi.fn();
    const voided = withdrawAsks({ pending: { answer: ask }, identityPending: { answer: identity } as never, unlockPending: { answer: unlock } as never, captchaPending: { skip } as never, paused: { source: 'tool', resume } });
    expect(ask).toHaveBeenCalledWith('deny');
    expect(identity).toHaveBeenCalledWith({ choice: 'deny' });
    expect(unlock).toHaveBeenCalledWith('withdrawn');
    expect(skip).toHaveBeenCalled();
    expect(resume).toHaveBeenCalled();
    expect(voided).toBe(true);
  });

  it('leaves a pause the user asked for, and voids nothing when nothing asks', () => {
    const resume = vi.fn();
    expect(withdrawAsks({ ...none, paused: { source: 'user', resume } })).toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });
});
