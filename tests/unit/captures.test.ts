// @vitest-environment happy-dom
import { readOnlyAll } from '../../src/lib/files/rights';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('chrome', {
    debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
    tabs: {
      onCreated: { addListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      onReplaced: { addListener: () => {}, removeListener: () => {} },
      get: async (id: number) => ({ id, url: 'https://example.com/' }),
    },
    scripting: { executeScript: async () => [{ result: undefined }] },
  });
});

import { executeTool, type ToolContext } from '../../src/lib/agent/tools';
import { getToolDefs } from '../../src/lib/agent/tool-defs';
import { chatClientId } from '../../src/lib/chat-session';
import { clearAllCaptures, forgetCaptures, hasCaptures, MAX_CAPTURES_PER_CLIENT, MAX_CAPTURE_BYTES, saveCapture, validateCaptureName } from '../../src/lib/files/captures';
import type { FolderSource } from '../../src/lib/files/store';
import { forgetClient } from '../../src/lib/read/store';
import type { BrowserController } from '../../src/lib/browser/actions';

// 1x1 JPEG and PNG data URLs
const SAMPLE_JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const SAMPLE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function fakeBrowser(shotDataUrl = SAMPLE_JPEG, pageShots: string[] = [shotDataUrl]): BrowserController & { uploaded: File[] } {
  const uploaded: File[] = [];
  return {
    tabId: 1,
    lastTarget: undefined,
    uploaded,
    screenshot: vi.fn(async () => shotDataUrl),
    pageScreenshots: vi.fn(async () => ({ text: 'Overview attached.', images: pageShots })),
    setFile: vi.fn(async (_ref: number, file: File) => {
      uploaded.push(file);
      return `Attached ${file.name}`;
    }),
    settle: vi.fn(async () => {}),
    snapshotText: vi.fn(async () => '<page_snapshot>https://example.com/form</page_snapshot>'),
    describe: vi.fn(async () => ({ role: 'file-input', name: 'Upload', tag: 'input' })),
    snapshot: vi.fn(async () => ({ url: 'https://example.com/form', title: 'Form', elements: [] })),
    tab: vi.fn(async () => ({ id: 1, url: 'https://example.com/form', title: 'Form' })),
  } as unknown as BrowserController & { uploaded: File[] };
}

function makeCtx(browser: BrowserController, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    browser,
    
    vision: true,
    ...overrides,
  };
}

describe('session screenshot captures (@captures/)', () => {
  beforeEach(() => {
    clearAllCaptures();
  });

  it('validates save_as filenames strictly', () => {
    expect(validateCaptureName('창원의회_유튜브구독.jpg').ok).toBe(true);
    expect(validateCaptureName('proof-01.PNG').ok).toBe(true);
    expect(validateCaptureName('photo.jpeg').ok).toBe(true);

    for (const bad of ['', '   ', '../evil.jpg', 'sub/a.jpg', 'sub\\a.jpg', '.hidden.jpg', 'a.gif', 'a.svg', 'a.txt', 'noext', 'bad\nname.jpg']) {
      expect(validateCaptureName(bad).ok, `expected "${bad}" to fail`).toBe(false);
    }
  });

  it('captures, lists, reads, and uploads multiple screenshots by name without local folders', async () => {
    const b = fakeBrowser(SAMPLE_JPEG);
    const confirmUpload = vi.fn(async () => true);
    const ctx = makeCtx(b, { confirmUpload });

    const s1 = await executeTool('screenshot', { save_as: '창원의회_유튜브.jpg' }, ctx);
    expect(s1.error).toBeFalsy();
    expect(s1.text).toContain('@captures/창원의회_유튜브.jpg');

    const s2 = await executeTool('screenshot', { save_as: '창원의회_페북.jpeg' }, ctx);
    expect(s2.error).toBeFalsy();
    expect(s2.text).toContain('@captures/창원의회_페북.jpeg');

    const rootList = await executeTool('list_files', {}, ctx);
    expect(rootList.text).toContain('@captures/');
    expect(rootList.text).toContain('@captures/창원의회_유튜브.jpg');
    expect(rootList.text).toContain('@captures/창원의회_페북.jpeg');

    const capList = await executeTool('list_files', { path: '@captures' }, ctx);
    expect(capList.text).toContain('@captures/창원의회_유튜브.jpg');
    expect(capList.text).toContain('@captures/창원의회_페북.jpeg');

    const read = await executeTool('read_file', { path: '@captures/창원의회_유튜브.jpg' }, ctx);
    expect(read.error).toBeFalsy();
    expect(read.images?.length).toBe(1);

    const up = await executeTool('upload_file', { ref: 5, path: '@captures/창원의회_유튜브.jpg' }, ctx);
    expect(up.error).toBeFalsy();
    expect(confirmUpload).toHaveBeenCalledTimes(1);
    expect(b.uploaded).toHaveLength(1);
    expect(b.uploaded[0].name).toBe('창원의회_유튜브.jpg');
  });

  it('does not shadow a connected local folder named Captures', async () => {
    const localFile = new File(['hello-local'], 'note.txt', { type: 'text/plain' });
    const localCapturesFolder: FolderSource = {
      id: 'f-captures',
      name: 'Captures',
      kind: 'memory',
      permission: 'granted',
      addedAt: 0,
      files: new Map([['note.txt', localFile]]),
    };
    const b = fakeBrowser(SAMPLE_JPEG);
    const ctx = makeCtx(b, { folderRights: readOnlyAll(() => [localCapturesFolder]), confirmUpload: async () => true });

    await executeTool('screenshot', { save_as: 'session.jpg' }, ctx);

    // Local folder "Captures" remains readable and uploadable.
    const localList = await executeTool('list_files', { path: 'Captures' }, ctx);
    expect(localList.text).toContain('Captures/note.txt');
    const localRead = await executeTool('read_file', { path: 'Captures/note.txt' }, ctx);
    expect(localRead.error).toBeFalsy();
    expect(localRead.text).toContain('hello-local');

    // Session capture lives separately under "@captures".
    const sessionList = await executeTool('list_files', { path: '@captures' }, ctx);
    expect(sessionList.text).toContain('@captures/session.jpg');
  });

  it('fails instead of silently saving mismatched format when conversion is unavailable', async () => {
    // In happy-dom, OffscreenCanvas / createImageBitmap are unavailable, so saving JPEG bytes as .png must fail cleanly.
    const r = await saveCapture('mcp:fmt', 'wrong.png', SAMPLE_JPEG);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('Failed to convert');
  });

  it('returns an error when save_as is given but screenshot produces zero images', async () => {
    const b = fakeBrowser(SAMPLE_JPEG, []);
    const ctx = makeCtx(b);
    const out = await executeTool('screenshot', { overview: true, save_as: 'empty.jpg' }, ctx);
    expect(out.error).toBe(true);
    expect(out.text).toContain('Could not save');
  });

  it('refuses overwriting an existing capture name (including case/Unicode NFC duplicates)', async () => {
    const b = fakeBrowser(SAMPLE_JPEG);
    const ctx = makeCtx(b);

    const first = await executeTool('screenshot', { save_as: 'Proof.jpg' }, ctx);
    expect(first.error).toBeFalsy();

    const dup = await executeTool('screenshot', { save_as: 'proof.jpg' }, ctx);
    expect(dup.error).toBe(true);
    expect(dup.text).toContain('already exists');

    const kr1 = await executeTool('screenshot', { save_as: '창원.jpg'.normalize('NFC') }, ctx);
    expect(kr1.error).toBeFalsy();
    const kr2 = await executeTool('screenshot', { save_as: '창원.jpg'.normalize('NFD') }, ctx);
    expect(kr2.error).toBe(true);
  });

  it('two saves of the same name at once keep the first capture and refuse the second', async () => {
    const [a, b] = await Promise.all([
      saveCapture('mcp:race', 'same.jpg', SAMPLE_JPEG),
      saveCapture('mcp:race', 'same.jpg', SAMPLE_JPEG),
    ]);
    expect([a.ok, b.ok]).toEqual([true, false]);
    if (!b.ok) expect(b.error).toContain('already exists');
  });

  it('concurrent saves cannot go past the capture limit', async () => {
    for (let i = 1; i < MAX_CAPTURES_PER_CLIENT; i++) {
      expect((await saveCapture('mcp:race-limit', `shot-${i}.jpg`, SAMPLE_JPEG)).ok).toBe(true);
    }
    const results = await Promise.all([
      saveCapture('mcp:race-limit', 'last-a.jpg', SAMPLE_JPEG),
      saveCapture('mcp:race-limit', 'last-b.jpg', SAMPLE_JPEG),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('enforces max capture count without evicting older captures and enforces per-file size limit', async () => {
    for (let i = 1; i <= MAX_CAPTURES_PER_CLIENT; i++) {
      const r = await saveCapture('mcp:s1', `shot-${i}.jpg`, SAMPLE_JPEG);
      expect(r.ok).toBe(true);
    }
    const overCount = await saveCapture('mcp:s1', 'shot-21.jpg', SAMPLE_JPEG);
    expect(overCount.ok).toBe(false);
    if (!overCount.ok) expect(overCount.error).toContain(String(MAX_CAPTURES_PER_CLIENT));

    const list = await executeTool('list_files', { path: '@captures' }, makeCtx(fakeBrowser(), { clientId: 'mcp:s1' }));
    expect(list.text).toContain('@captures/shot-1.jpg');

    const hugeBase64 = Buffer.alloc(MAX_CAPTURE_BYTES + 1024, 0x41).toString('base64');
    const overSize = await saveCapture('mcp:s2', 'huge.png', `data:image/png;base64,${hugeBase64}`);
    expect(overSize.ok).toBe(false);
    if (!overSize.ok) expect(overSize.error).toContain('too large');
  });

  it('isolates captures per MCP client and clears them on disconnect', async () => {
    const b = fakeBrowser(SAMPLE_PNG);
    const ctxA = makeCtx(b, { clientId: 'mcp:client-a' });
    const ctxB = makeCtx(b, { clientId: 'mcp:client-b' });

    await executeTool('screenshot', { save_as: 'only-a.png' }, ctxA);

    const listB = await executeTool('list_files', { path: '@captures' }, ctxB);
    expect(listB.text).toBe('No files.');

    const upB = await executeTool('upload_file', { ref: 1, path: '@captures/only-a.png' }, ctxB);
    expect(upB.error).toBe(true);

    forgetClient('mcp:client-a');
    const listAAfter = await executeTool('list_files', { path: '@captures' }, ctxA);
    expect(listAAfter.text).toBe('No files.');
  });

  it('keeps each chat view’s captures to that view and forgets only its own', async () => {
    const b = fakeBrowser(SAMPLE_PNG);
    const viewA = makeCtx(b, { clientId: chatClientId('v1') });
    const viewB = makeCtx(b, { clientId: chatClientId('v2'), confirmUpload: vi.fn(async () => true) });

    await executeTool('screenshot', { save_as: 'a.png' }, viewA);
    await executeTool('screenshot', { save_as: 'b.png' }, viewB);

    // Neither view lists, reads or uploads the other's capture.
    expect((await executeTool('list_files', { path: '@captures' }, viewB)).text).toContain('b.png');
    expect((await executeTool('list_files', { path: '@captures' }, viewB)).text).not.toContain('a.png');
    expect((await executeTool('read_file', { path: '@captures/a.png' }, viewB)).error).toBe(true);
    expect((await executeTool('upload_file', { ref: 1, path: '@captures/a.png' }, viewB)).error).toBe(true);

    // New chat in view B forgets B's captures only.
    forgetCaptures(chatClientId('v2'));
    expect(hasCaptures(chatClientId('v2'))).toBe(false);
    expect((await executeTool('list_files', { path: '@captures' }, viewA)).text).toContain('a.png');
    // The same name can be saved again in each view.
    expect((await executeTool('screenshot', { save_as: 'a.png' }, viewB)).error).toBeFalsy();

    // Closing a view (forgetClient) takes its captures too, and nobody else's.
    forgetClient(chatClientId('v2'));
    expect(hasCaptures(chatClientId('v2'))).toBe(false);
    expect(hasCaptures(chatClientId('v1'))).toBe(true);
  });

  it('exposes screenshot.save_as and file/upload tools when vision is enabled even with no local folders', () => {
    const defs = getToolDefs({ vision: true });
    const names = defs.map((d) => d.name);
    expect(names).toEqual(expect.arrayContaining(['screenshot', 'list_files', 'read_file', 'upload_file']));
    const shot = defs.find((d) => d.name === 'screenshot');
    expect(shot?.parameters.properties).toHaveProperty('save_as');

    const noVisionNoFolders = getToolDefs({ vision: false }).map((d) => d.name);
    expect(noVisionNoFolders).not.toContain('list_files');
    expect(noVisionNoFolders).not.toContain('upload_file');
  });
});
