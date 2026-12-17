import { describe, expect, it, vi } from 'vitest';
import { CaptureShare } from '../../src/sidepanel/sessions/capture-share';

describe('CaptureShare', () => {
  it('is off for every run until the user turns it on', () => {
    const share = new CaptureShare();

    expect(share.shared('r1')).toBe(false);
  });

  it('turns on and off per run, and tells listeners only about real changes', () => {
    const share = new CaptureShare();
    const listener = vi.fn();
    share.subscribe(listener);

    expect(share.set('r1', true)).toBe(true);
    expect(share.set('r1', true)).toBe(false);
    expect(share.shared('r1')).toBe(true);
    expect(share.shared('r2')).toBe(false);
    expect(share.set('r1', false)).toBe(true);

    expect(listener).toHaveBeenCalledTimes(2);
    expect(share.getVersion()).toBe(2);
  });

  it('cannot be changed once the run has ended', () => {
    const share = new CaptureShare();
    share.set('r1', true);

    expect(share.set('r1', false, true)).toBe(false);
    expect(share.shared('r1')).toBe(true);
  });

  it('forgets a run that is gone', () => {
    const share = new CaptureShare();
    share.set('r1', true);

    share.forget('r1');

    expect(share.shared('r1')).toBe(false);
  });
});
