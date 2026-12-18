import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CaptureShare, handOverCaptures } from '../../src/sidepanel/sessions/capture-share';
import { clearAllCaptures, copyCaptures, getCaptureFile, listCaptureEntries, saveCapture } from '../../src/lib/files/captures';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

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

describe('capture hand-over', () => {
  beforeEach(() => clearAllCaptures());

  it('copies nothing when the user did not choose to share', async () => {
    await saveCapture('delegate:r1', 'a.png', PNG);

    expect(handOverCaptures(new CaptureShare(), 'r1', 'delegate:r1', 'mcp:lane-1')).toEqual([]);
    expect(listCaptureEntries('mcp:lane-1')).toEqual([]);
  });

  it('copies the run captures into the requester and names them as artifacts', async () => {
    const share = new CaptureShare();
    share.set('r1', true);
    await saveCapture('delegate:r1', 'a.png', PNG);
    await saveCapture('delegate:r1', 'b.png', PNG);
    await saveCapture('delegate:r2', 'other.png', PNG);

    const artifacts = handOverCaptures(share, 'r1', 'delegate:r1', 'mcp:lane-1');

    expect(artifacts).toEqual([
      { id: 'r1-1', run: 'r1', path: '@captures/a.png' },
      { id: 'r1-2', run: 'r1', path: '@captures/b.png' },
    ]);
    expect(listCaptureEntries('mcp:lane-1').map((e) => e.path)).toEqual(['@captures/a.png', '@captures/b.png']);
    expect(listCaptureEntries('delegate:r2')).toHaveLength(1);
    expect(listCaptureEntries('mcp:lane-2')).toEqual([]);
  });

  it('never overwrites a file the requester has: a taken name gets a number', async () => {
    await saveCapture('mcp:lane-1', 'a.png', PNG);
    await saveCapture('delegate:r1', 'a.png', PNG);
    const mine = getCaptureFile('mcp:lane-1', '@captures/a.png');

    const { copied } = copyCaptures('delegate:r1', 'mcp:lane-1');

    expect(copied).toEqual([{ from: '@captures/a.png', path: '@captures/a-2.png' }]);
    expect(getCaptureFile('mcp:lane-1', '@captures/a.png')).toBe(mine);
    expect(getCaptureFile('mcp:lane-1', '@captures/a-2.png').size).toBe(mine.size);
  });

  it('stops at the requester limit and counts what did not fit', async () => {
    for (let i = 0; i < 19; i++) await saveCapture('mcp:lane-1', `m${i}.png`, PNG);
    await saveCapture('delegate:r1', 'x.png', PNG);
    await saveCapture('delegate:r1', 'y.png', PNG);

    const { copied, skipped } = copyCaptures('delegate:r1', 'mcp:lane-1');

    expect(copied).toHaveLength(1);
    expect(skipped).toBe(1);
  });
});
