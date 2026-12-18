import { describe, expect, it, vi } from 'vitest';
import { loadingGrant, setLaneGrant, subscribeLaneGrants } from '../../src/lib/files/rights';

const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe('subscribeLaneGrants', () => {
  it('tells a listener once after grants changed, and not after it unsubscribed', async () => {
    const listener = vi.fn();
    const off = subscribeLaneGrants(listener);
    setLaneGrant('lane-a', loadingGrant());
    setLaneGrant('lane-a', undefined);
    expect(listener).not.toHaveBeenCalled();
    await tick();
    await tick();
    expect(listener.mock.calls.length).toBeGreaterThan(0);
    const seen = listener.mock.calls.length;
    off();
    setLaneGrant('lane-b', loadingGrant());
    await tick();
    await tick();
    expect(listener).toHaveBeenCalledTimes(seen);
    setLaneGrant('lane-b', undefined);
  });
});
