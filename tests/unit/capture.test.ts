import { describe, expect, it, vi } from 'vitest';

const captureVisibleTab = vi.fn(async () => 'data:image/png;base64,');
vi.stubGlobal('chrome', { tabs: { captureVisibleTab } });
const { captureRect, TabNotShownError } = await import('../../src/lib/translate/pixels');

describe('screen capture of an image', () => {
  it('does not capture when the user moved to another tab meanwhile', async () => {
    await expect(captureRect(1, { x: 0, y: 0, width: 10, height: 10 }, 100, 1280, async () => false)).rejects.toBeInstanceOf(TabNotShownError);
    expect(captureVisibleTab).not.toHaveBeenCalled();
  });

  it('throws away a capture taken while the tab was being switched', async () => {
    let n = 0;
    await expect(captureRect(1, { x: 0, y: 0, width: 10, height: 10 }, 100, 1280, async () => n++ === 0)).rejects.toBeInstanceOf(TabNotShownError);
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
  });
});
