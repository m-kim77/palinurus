import { describe, expect, it } from 'vitest';
import { levelsAllowed, limitWhileRunning } from '../../src/lib/projects/rights-change';

describe('rights changes while a session runs', () => {
  it('lets everything through when the session is stopped', () => {
    const r = limitWhileRunning({ a: 'off', b: 'ro' }, { a: 'rw', b: 'off' }, false);
    expect(r).toEqual({ rights: { a: 'rw', b: 'off' }, held: [] });
  });

  it('holds back growth while the session runs, and keeps the current level', () => {
    const r = limitWhileRunning({ a: 'off', b: 'ro', c: 'ro' }, { a: 'ro', b: 'rw', c: 'ro' }, true);
    expect(r.rights).toEqual({ a: 'off', b: 'ro', c: 'ro' });
    expect(r.held.sort()).toEqual(['a', 'b']);
  });

  it('applies taking rights back at once, even mixed with a held growth', () => {
    const r = limitWhileRunning({ a: 'rw', b: 'ro', c: 'off' }, { a: 'ro', b: 'off', c: 'ro' }, true);
    expect(r.rights).toEqual({ a: 'ro', b: 'off', c: 'off' });
    expect(r.held).toEqual(['c']);
  });

  it('counts a folder the session does not have yet as off', () => {
    expect(limitWhileRunning({}, { new: 'ro' }, true)).toEqual({ rights: { new: 'off' }, held: ['new'] });
    expect(limitWhileRunning({}, { new: 'off' }, true).held).toEqual([]);
  });

  it('offers only equal or lower choices while running', () => {
    expect(levelsAllowed('ro', true)).toEqual(['off', 'ro']);
    expect(levelsAllowed('off', true)).toEqual(['off']);
    expect(levelsAllowed('rw', true)).toEqual(['off', 'ro', 'rw']);
    expect(levelsAllowed('off', false)).toEqual(['off', 'ro', 'rw']);
  });

  it('does not take a prototype key for a level', () => {
    expect(limitWhileRunning({}, { toString: 'ro' as const }, true).held).toEqual(['toString']);
  });
});
