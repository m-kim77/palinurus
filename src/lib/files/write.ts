import { siteRefusal } from '../agent/sites';
import { t } from '../i18n';
import type { ToolContext, ToolOutput } from '../agent/tools';
import { getCaptureFile, isCapturesPath } from './captures';
import { usableFolders, type FolderRights } from './rights';
import { matchFolder } from './store';

const MAX_TEXT = 1024 * 1024;
const conflict = 'File changed. Read it again before editing.';
const refused = 'No write access. Select a writable project folder and grant Chrome read/write access.';

export function writable(rights?: FolderRights) {
  return usableFolders(rights, 'rw').filter((f) => f.kind === 'handle' && f.handle && f.permission === 'granted');
}

async function digest(blob: Blob): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Bind an edit to a recent read in this session, not to a hash supplied by the model.
const revisions = new Map<string, { owner?: string; folder: string; name: string; hash: string; modified: number }>();
export async function readRevision(ctx: ToolContext, path: string, file: File): Promise<string> {
  const [folder, name, ...rest] = path.split('/');
  const root = matchFolder(writable(ctx.folderRights), folder);
  if (!root || !name || rest.length || file.size > MAX_TEXT || ctx.readOnly) return '';
  const id = crypto.randomUUID();
  const hash = await digest(file);
  if (revisions.size >= 256) revisions.delete(revisions.keys().next().value!);
  revisions.set(id, { owner: ctx.clientId, folder: root.id, name, hash, modified: file.lastModified });
  return ' (revision ' + id + ')';
}

async function existing(dir: FileSystemDirectoryHandle, name: string) {
  try { return await dir.getFileHandle(name); }
  catch (err) {
    if (err instanceof DOMException && err.name === 'NotFoundError') return undefined;
    throw err;
  }
}

/** The browser only ever receives a leaf name under a granted directory. A nested project
 * can have a stricter grant than its parent, so a subfolder must be granted in its own right. */
export async function writeProjectFile(args: Record<string, unknown>, ctx: ToolContext, download = false): Promise<ToolOutput> {
  if (ctx.readOnly || typeof args.path !== 'string') throw new Error(refused);
  const parts = args.path.split('/');
  const name = parts.pop()!;
  if (parts.length > 1 || parts.some((v) => !v || v === '.' || v === '..') || name.length > 180 ||
      !name || name.trim() !== name || name.startsWith('.') || /[\\:\p{Cc}\p{Cf}]|[. ]$/u.test(name) ||
      /^(?:agents\.md|claude\.md|gemini\.md|opencode\.jsonc?)$/i.test(name))
    throw new Error('Use a file name directly inside a granted folder. For a subfolder, grant it separately.');
  const choices = writable(ctx.folderRights);
  let folder = parts.length ? matchFolder(choices, parts[0]) : choices.length === 1 ? choices[0] : undefined;
  if (!parts.length && args.revision !== undefined) throw new Error('Editing requires the original folder and file name.');
  if (!parts.length && choices.length > 1 && ctx.requestUserAction) {
    const answer = await ctx.requestUserAction('other', t('저장할 폴더 선택 · ', 'Choose a folder · ') + name, choices.map((c) => c.name));
    if (!answer.resumed) return { text: 'Save cancelled.', aborted: true };
    folder = choices[Number(answer.note?.trim()) - 1];
  }
  if (!folder?.handle) throw new Error(refused);
  const target = folder;
  const dir = folder.handle;
  const check = async () => {
    let rights = ctx.folderRights;
    if (ctx.livePolicy) {
      const live = await ctx.livePolicy();
      if (!live || (ctx.delegated && !live.folders)) throw new Error(refused);
      if (live.folders) rights = () => live.folders!;
    }
    const now = writable(rights).find((f) => f.id === target.id && f.name === target.name);
    if (!now?.handle || !(await dir.isSameEntry(now.handle)) || ctx.signal?.aborted) throw new Error(refused);
  };
  const capture = args.capture;
  let body: Blob;
  if (download) {
    if (args.revision !== undefined || args.text !== undefined || capture !== undefined) throw new Error('Download to a new file only.');
    body = await downloadLink(ctx, args.ref, target.name + '/' + name);
  } else if (typeof capture === 'string' && isCapturesPath(capture) && args.text === undefined && args.revision === undefined) {
    body = getCaptureFile(ctx.clientId, capture);
    if (!(body.type === 'image/png' ? /\.png$/i : /\.jpe?g$/i).test(name)) throw new Error('Keep the screenshot file extension.');
  } else if (typeof args.text === 'string' && capture === undefined) {
    body = new Blob([args.text]);
    if (body.size > MAX_TEXT) throw new Error('Text limit is 1 MiB.');
  } else throw new Error('Provide text or a session capture.');
  const key = typeof args.revision === 'string' ? args.revision : '';
  const rev = revisions.get(key);
  if (args.revision !== undefined && (!rev || rev.owner !== ctx.clientId || rev.folder !== target.id || rev.name !== name)) throw new Error(conflict);
  const expected = await digest(body);
  // One short commit at a time across all panels, even when two handles name the same directory.
  return navigator.locks.request('palinurus-project-write', async () => {
    await check();
    let leaf = name;
    let handle = await existing(dir, leaf);
    if (rev) {
      if (!handle || revisions.get(key) !== rev) throw new Error(conflict);
    } else {
      const dot = name.lastIndexOf('.');
      for (let n = 2; handle; n++) {
        if (n > 100) throw new Error('Choose another file name.');
        leaf = (dot < 0 ? name : name.slice(0, dot)) + ' (' + n + ')' + (dot < 0 ? '' : name.slice(dot));
        handle = await existing(dir, leaf);
      }
      await check();
      handle = await dir.getFileHandle(leaf, { create: true });
    }
    // A late result must not commit to a folder revoked during the file dialog.
    await check();
    const stream = await handle.createWritable({ mode: 'exclusive' } as FileSystemCreateWritableOptions);
    try {
      const before = await handle.getFile();
      if (rev ? before.size > MAX_TEXT || before.lastModified !== rev.modified || await digest(before) !== rev.hash : before.size !== 0) throw new Error(conflict);
      await stream.write(body);
      const current = await dir.getFileHandle(leaf);
      const file = await current.getFile();
      if (!(await handle.isSameEntry(current)) || file.lastModified !== before.lastModified || file.size !== before.size ||
          (rev && await digest(file) !== rev.hash)) throw new Error(conflict);
      await check();
      await stream.close();
    } catch (err) {
      await stream.abort().catch(() => {});
      throw err;
    }
    if (rev) revisions.delete(key);
    const saved = await handle.getFile();
    if (saved.size !== body.size || await digest(saved) !== expected) throw new Error('Save could not be verified. Check the file before retrying.');
    return { text: (rev ? 'Updated ' : 'Created ') + target.name + '/' + leaf + ' (' + body.size + ' bytes).' };
  });
}

const MAX_DOWNLOAD = 10 * 1024 * 1024;

// Only a real link in the selected document. Do not monitor Chrome downloads
// or collect another run's files. No redirects, ambient cookies or arbitrary URLs.
async function downloadLink(ctx: ToolContext, ref: unknown, path: string): Promise<Blob> {
  if (!ctx.requestUserAction || ctx.unattended || !Number.isSafeInteger(ref) || Number(ref) < 1 ||
      !/\.(pdf|txt|csv|json|png|jpe?g|webp)$/i.test(path)) throw new Error('Use a page link and a PDF, text, CSV, JSON or image file name.');
  const source = async () => {
    const [href, page, tab, live] = await Promise.all([ctx.browser.navTarget(Number(ref)), ctx.browser.links(), ctx.browser.tab(), ctx.livePolicy?.()]);
    if (!href || !tab.url || (ctx.livePolicy && !live)) throw new Error('Cannot verify the download source.');
    const url = new URL(href);
    url.hash = '';
    const sites = live ? live.sites : ctx.sites;
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== page.origin || new URL(tab.url).origin !== page.origin ||
        !page.links.some((link) => link.href === url.href) || (sites && siteRefusal(url.href, sites))) throw new Error('Only a direct HTTPS link on the current site can be saved.');
    return url;
  };
  const url = await source();
  const title = t('이 링크의 파일을 저장할까요?', 'Save this linked file?');
  const answer = await ctx.requestUserAction('confirm', title + '\n' + url.origin + url.pathname + '\n→ ' + path);
  if (!answer.resumed || ctx.signal?.aborted || (await source()).href !== url.href) throw new Error('Download cancelled or link changed.');
  const response = await fetch(url, { signal: ctx.signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_DOWNLOAD) {
    await response.body?.cancel();
    throw new Error('Download failed or larger than 10 MiB.');
  }
  const reader = response.body.getReader();
  const parts: Blob[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_DOWNLOAD) {
      await reader.cancel();
      throw new Error('Download larger than 10 MiB.');
    }
    parts.push(new Blob([new Uint8Array(value)]));
  }
  if (!size) throw new Error('Empty download.');
  return new Blob(parts);
}
