import { describe, expect, it, vi } from 'vitest';
import { laneStops } from '../../src/sidepanel/lane-stop';

describe('laneStops', () => {
  it('runs every stop of the lane and no other lane', () => {
    const a = vi.fn();
    const b = vi.fn();
    const other = vi.fn();
    laneStops.register('x', a);
    laneStops.register('x', b);
    laneStops.register('y', other);
    laneStops.stop('x');
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
  });

  it('forgets a stop once it is unregistered', () => {
    const a = vi.fn();
    const off = laneStops.register('z', a);
    off();
    laneStops.stop('z');
    expect(a).not.toHaveBeenCalled();
  });
});
