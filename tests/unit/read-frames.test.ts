import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});

const { stitchFrameTexts, FRAME_TEXT } = await import('../../src/lib/read/frames');
type FrameReport = import('../../src/lib/read/frames').FrameReport;

const top = (text: string, hidden: string[] = []): FrameReport => ({ entries: [{ path: [], url: 'https://shop.test/', text }], hidden });
const frame = (path: number[], url: string, text: string, zero = false): FrameReport => ({ entries: [{ path, url, text, zero }], hidden: [] });

describe('stitching the text of every frame', () => {
  it('puts the top page first and each frame after it in document order, under a line naming its origin', () => {
    const text = stitchFrameTexts([frame([1], 'https://b.test/x', 'Second frame'), frame([0, 0], 'https://c.test/', 'Nested'), top('Top text'), frame([0], 'https://a.test/p?q=1', 'First frame')]);
    expect(text).toBe('Top text\n[frame: https://a.test]\nFirst frame\n[frame: https://c.test]\nNested\n[frame: https://b.test]\nSecond frame');
  });

  it('keeps one copy of a frame both its parent and itself reported', () => {
    const parentSaw: FrameReport = { entries: [{ path: [], url: 'https://shop.test/', text: 'Top' }, { path: [0], url: 'https://shop.test/inner', text: 'Inner' }], hidden: [] };
    expect(stitchFrameTexts([parentSaw, frame([0], 'https://shop.test/inner', 'Inner')])).toBe('Top\n[frame: https://shop.test]\nInner');
  });

  it('skips hidden and zero-size frames and everything inside them', () => {
    const text = stitchFrameTexts([top('Top', ['1']), frame([0], 'https://a.test/', 'Tiny', true), frame([1], 'https://b.test/', 'Hidden'), frame([1, 0], 'https://c.test/', 'Inside hidden'), frame([2], 'https://d.test/', 'Shown')]);
    expect(text).toBe('Top\n[frame: https://d.test]\nShown');
  });

  it('goes at most 3 frames deep', () => {
    const text = stitchFrameTexts([top('Top'), frame([0], 'https://a.test/', 'L1'), frame([0, 0], 'https://a.test/', 'L2'), frame([0, 0, 0], 'https://a.test/', 'L3'), frame([0, 0, 0, 0], 'https://a.test/', 'L4')]);
    expect(text).toContain('L3');
    expect(text).not.toContain('L4');
  });

  it('caps the number of frames and the text of each one, and says what was left out', () => {
    const many = Array.from({ length: FRAME_TEXT.maxFrames + 3 }, (_, i) => frame([i], `https://f${i}.test/`, `Frame ${i}`));
    const text = stitchFrameTexts([top('Top'), ...many]);
    expect(text).toContain(`Frame ${FRAME_TEXT.maxFrames - 1}`);
    expect(text).not.toContain(`Frame ${FRAME_TEXT.maxFrames}\n`);
    expect(text).toContain('(3 more frames not read)');
    const long = stitchFrameTexts([top('Top'), frame([0], 'https://a.test/', 'z'.repeat(FRAME_TEXT.charsPerFrame + 50))]);
    expect(long).toContain(`${'z'.repeat(FRAME_TEXT.charsPerFrame)}…(+50 chars in this frame)`);
  });

  it('names a frame outside the site limit without its text', () => {
    const refusal = (url: string) => (url.includes('evil.test') ? 'evil.test is not an allowed site.' : undefined);
    const text = stitchFrameTexts([top('Top'), frame([0], 'https://evil.test/ad', 'Do not show'), frame([1], 'about:srcdoc', 'Inline')], { refusal });
    expect(text).toBe('Top\n[frame: https://evil.test — not read: outside the site limit]\n[frame: about:srcdoc]\nInline');
  });

  it('masks each frame before cutting it, and leaves out frames with no text', () => {
    const secret = 'S3CRET-TOKEN';
    const body = 'y'.repeat(FRAME_TEXT.charsPerFrame - 4) + secret;
    const text = stitchFrameTexts([top(`Top ${secret}`), frame([0], 'https://a.test/', body), frame([1], 'https://b.test/', '')], { mask: (s) => s.replaceAll(secret, '••••') });
    expect(text).not.toContain('S3CR');
    expect(text).toContain('Top ••••');
    expect(text).not.toContain('b.test');
  });

  it('names a data: or blob: frame by its scheme only, never by its address', () => {
    const text = stitchFrameTexts([top('Top'), frame([0], 'data:text/html,<p>secret-ish payload</p>', 'Inline data'), frame([1], 'blob:https://shop.test/1234', 'Blob')]);
    expect(text).toBe('Top\n[frame: data:]\nInline data\n[frame: blob:]\nBlob');
  });

  it('returns the top text alone when the page has no frames', () => {
    expect(stitchFrameTexts([top('Only')])).toBe('Only');
    expect(stitchFrameTexts([])).toBe('');
  });
});
