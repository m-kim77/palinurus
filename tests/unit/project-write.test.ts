// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRevision, writeProjectFile } from '../../src/lib/files/write';
import type { ToolContext } from '../../src/lib/agent/tools';
import { saveCapture } from '../../src/lib/files/captures';

function fixture() {
  let allowed = true;
  let file = new File(['before'], 'note.txt', { lastModified: 10 });
  let pending: Blob;
  const close = vi.fn(async () => { file = new File([pending], 'note.txt'); });
  const abort = vi.fn(async () => {});
  const handle = {
    getFile: async () => file,
    isSameEntry: async (other: unknown) => other === handle,
    createWritable: async () => ({ write: async (body: Blob) => { pending = body; }, close, abort }),
  };
  const directory = {
    isSameEntry: async (other: unknown) => other === directory,
    getFileHandle: async (name: string, opts?: {create: boolean}) => {
      if (name !== file.name) {
        if (!opts?.create) throw new DOMException('absent', 'NotFoundError');
        file = new File([], name);
      }
      return handle;
    },
  };
  const href = 'https://example.org/report.csv';
  const ctx = {
    clientId: 'session1',
    browser: { navTarget: async () => href, tab: async () => ({ url: href }), links: async () => ({ origin: 'https://example.org', links: [{ href }] }) },
    folderRights: () => allowed ? [{ right: 'rw', folder: { id: 'id', name: 'Docs', permission: 'granted', kind: 'handle', handle: directory } }] : [],
    requestUserAction: async () => ({ resumed: true }),
  } as unknown as ToolContext;
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => unknown) => run() } });
  return { ctx, abort, close, file: () => file, revoke: () => { allowed = false; }, edit: () => { file = new File(['edited'], 'note.txt', { lastModified: 10 }); } };
}

afterEach(() => vi.unstubAllGlobals());

describe('project saves', () => {
  it('detects a same-length edit even when modification time is unchanged', async () => {
    const { ctx, file, edit, close, abort } = fixture();
    const path = 'Docs/note.txt';
    const revision = (await readRevision(ctx, path, file())).slice(11, -1);
    edit();
    await expect(writeProjectFile({ path, revision, text: 'replace' }, ctx)).rejects.toThrow('File changed');
    expect(close).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
  });

  it.each(['Docs/../x', '/Docs/x', 'Docs/.git', 'Docs/hidden/x', 'Elsewhere/x'])('never falls back for %s', async (path) => {
    const { ctx, close } = fixture();
    await expect(writeProjectFile({ path, text: 'x' }, ctx)).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
  });

  it('drops a write when the grant is taken back before commit', async () => {
    const { ctx, revoke, close, abort } = fixture();
    let reads = 0;
    ctx.livePolicy = async () => { if (++reads === 4) revoke(); return {}; };
    await expect(writeProjectFile({ path: 'result.txt', text: 'x' }, ctx)).rejects.toThrow('No write');
    expect(abort).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('downloads only a confirmed page link without credentials or redirects', async () => {
    const { ctx, file } = fixture();
    const fetch = vi.fn(async () => new Response('a,b'));
    vi.stubGlobal('fetch', fetch);
    await writeProjectFile({ path: 'Docs/report.csv', ref: 1 }, ctx, true);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
    expect(await file().text()).toBe('a,b');
    ctx.requestUserAction = async () => ({ resumed: false });
    await expect(writeProjectFile({ path: 'other.csv', ref: 1 }, ctx, true)).rejects.toThrow('cancelled');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('can only export a screenshot of the requesting session', async () => {
    const { ctx, file } = fixture();
    const args = { path: 'proof.jpg', capture: '@captures/proof.jpg' };
    expect((await saveCapture(ctx.clientId, 'proof.jpg', 'data:image/jpeg;base64,/9j/2Q==')).ok).toBe(true);
    await expect(writeProjectFile(args, { ...ctx, clientId: 'session2' })).rejects.toThrow();
    await writeProjectFile(args, ctx);
    expect(file().size).toBe(4);
  });
});
