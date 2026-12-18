import { t } from '../i18n';
/**
 * Local folders the model may read. Two sources:
 *  - "handle": picked with showDirectoryPicker(); the handle is persisted in
 *    IndexedDB so the folder survives restarts (Chrome may ask to re-allow).
 *  - "memory": chosen with <input webkitdirectory>; kept only for this session.
 * Browsers never expose absolute paths, so folders are addressed by name.
 */

export interface FolderSource {
  id: string;
  name: string;
  kind: 'handle' | 'memory';
  handle?: FileSystemDirectoryHandle;
  files?: Map<string, File>;
  permission: 'granted' | 'prompt' | 'denied';
  addedAt: number;
}

export const IGNORED_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv', '.next', 'dist', 'build', '.cache', '.idea', '.DS_Store']);
const TEXT_EXT =
  /\.(txt|md|markdown|json|jsonl|csv|tsv|xml|html?|css|scss|less|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|zsh|bash|ya?ml|toml|ini|cfg|conf|env|sql|log|vue|svelte|tex|rst|srt|vtt|graphql|proto|gradle|properties|bat|ps1|lua|r|dart|scala|ex|exs)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

type PermHandle = FileSystemDirectoryHandle & {
  queryPermission?(d: { mode: 'read' }): Promise<PermissionState>;
  requestPermission?(d: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  values(): AsyncIterable<FileSystemHandle>;
};

// ---------- IndexedDB (handles only) ----------
// The extension's earlier name, kept so folders connected before the rename stay connected.
const DB_NAME = 'browser-pilot';
const STORE = 'folders';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------- folder management ----------
let memoryFolders: FolderSource[] = [];

export function supportsDirectoryPicker() {
  return typeof (window as any).showDirectoryPicker === 'function';
}

export async function loadFolders(): Promise<FolderSource[]> {
  let stored: { id: string; name: string; handle: PermHandle; addedAt: number; projectOnly?: boolean }[] = [];
  try {
    stored = await idb('readonly', (s) => s.getAll());
  } catch {
    stored = [];
  }
  // A folder registered only in a project is not "connected": it stays out of this list until a session allows it.
  const handles = await Promise.all(
    stored
      .filter((f) => !f.projectOnly)
      .map(async (f) => ({
        id: f.id,
        name: f.name,
        kind: 'handle' as const,
        handle: f.handle,
        addedAt: f.addedAt,
        permission: ((await f.handle.queryPermission?.({ mode: 'read' })) ?? 'granted') as FolderSource['permission'],
      })),
  );
  return uniqueNames([...handles, ...memoryFolders].sort((a, b) => a.addedAt - b.addedAt));
}

/**
 * Paths start with the folder's name, so two folders called "docs" would both answer to "docs/…"
 * and the second could never be read. Later ones are shown and addressed as "docs (2)", "docs (3)".
 */
export function uniqueNames(folders: FolderSource[]): FolderSource[] {
  const taken = new Set<string>();
  return folders.map((f) => {
    let name = f.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${f.name} (${n})`;
    taken.add(name.toLowerCase());
    return name === f.name ? f : { ...f, name };
  });
}

export async function addFolderViaPicker(): Promise<void> {
  const handle: PermHandle = await (window as any).showDirectoryPicker({ mode: 'read', id: 'browser-pilot' });
  await idb('readwrite', (s) => s.put({ id: crypto.randomUUID(), name: handle.name, handle, addedAt: Date.now() }));
}

/** A handle a project registered. Kept apart from the connected-folders list: registering is not allowing. Returns the key for `ProjectFolder.handleId`. */
export async function saveProjectHandle(handle: FileSystemDirectoryHandle): Promise<string> {
  const id = crypto.randomUUID();
  await idb('readwrite', (s) => s.put({ id, name: handle.name, handle, addedAt: Date.now(), projectOnly: true }));
  return id;
}

export interface StoredHandle {
  handle: FileSystemDirectoryHandle;
  permission: FolderSource['permission'];
  /** True when only a project refers to it (see saveProjectHandle). */
  projectOnly: boolean;
}

/** The stored handle for a project folder, or undefined when it is gone (the folder was disconnected). */
export async function loadStoredHandle(id: string): Promise<StoredHandle | undefined> {
  let rec: { handle: PermHandle; projectOnly?: boolean } | undefined;
  try {
    rec = await idb('readonly', (s) => s.get(id));
  } catch {
    return undefined;
  }
  if (!rec) return undefined;
  const permission = ((await rec.handle.queryPermission?.({ mode: 'read' })) ?? 'granted') as FolderSource['permission'];
  return { handle: rec.handle, permission, projectOnly: rec.projectOnly === true };
}

export async function requestHandlePermission(handle: FileSystemDirectoryHandle, mode: 'read' | 'readwrite' = 'read'): Promise<boolean> {
  return ((await (handle as PermHandle).requestPermission?.({ mode })) ?? (mode === 'read' ? 'granted' : 'denied')) === 'granted';
}

// ---------- project-only handles, resolved for the file tools ----------
// A file tool asks for its folders synchronously, but a handle is read from IndexedDB. So the panel
// resolves a lane's project handles when rights are applied (and when the window is looked at
// again) and keeps them here, by stored id; laneFolderRights falls back to this list for a folder
// that is not among the connected ones.
let projectFolders: ReadonlyMap<string, FolderSource> = new Map();

/** Reads the stored handles with their permission now. A handle that is gone is dropped from the list. */
export async function refreshProjectFolders(handleIds: readonly string[]): Promise<void> {
  const found = await Promise.all(
    handleIds.map(async (id): Promise<[string, FolderSource] | undefined> => {
      const stored = await loadStoredHandle(id);
      if (!stored) return undefined;
      return [id, { id, name: stored.handle.name, kind: 'handle', handle: stored.handle, permission: stored.permission, addedAt: 0 }];
    }),
  );
  const next = new Map(projectFolders);
  handleIds.forEach((id) => next.delete(id));
  found.forEach((entry) => entry && next.set(entry[0], entry[1]));
  projectFolders = next;
}

/** A project folder's handle as last resolved by refreshProjectFolders. */
export const projectFolderOf = (id: string): FolderSource | undefined => projectFolders.get(id);

/** Deletes a handle only a project referred to. A connected folder stays connected. */
export async function dropProjectHandle(id: string): Promise<void> {
  const rec = await loadStoredHandle(id).catch(() => undefined);
  if (rec?.projectOnly) await idb('readwrite', (s) => s.delete(id));
}

export function addFolderFromFileList(list: FileList | File[]) {
  const groups = new Map<string, Map<string, File>>();
  for (const file of Array.from(list)) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const parts = rel.split('/');
    const root = parts.length > 1 ? parts[0] : t('첨부파일', 'attachments');
    const inner = parts.length > 1 ? parts.slice(1) : parts;
    if (inner.some((p) => IGNORED_DIRS.has(p))) continue;
    if (!groups.has(root)) groups.set(root, new Map());
    groups.get(root)!.set(inner.join('/'), file);
  }
  for (const [name, files] of groups) {
    memoryFolders = memoryFolders.filter((f) => f.name !== name);
    memoryFolders.push({ id: crypto.randomUUID(), name, kind: 'memory', files, permission: 'granted', addedAt: Date.now() });
  }
}

export async function removeFolder(f: FolderSource) {
  if (f.kind === 'memory') memoryFolders = memoryFolders.filter((m) => m.id !== f.id);
  else await idb('readwrite', (s) => s.delete(f.id));
}

const NEEDS_ALLOW = 'can be read again only once the user allows it';

/** For the AI and MCP clients: Chrome took the folder's access back (after a restart, say), and where the user gives it again. */
export function folderPermissionText(name: string): string {
  return (
    `Folder "${name}" ${NEEDS_ALLOW}: Chrome takes folder access back, for example after it restarts. Nothing was read. ` +
    `Tell the user to open the Palinurus side panel in Chrome, press the "${t('폴더', 'Folders')}" button under the chat box and press ` +
    `"${t('허용', 'Allow')}" next to "${name}", then call the tool again.`
  );
}

export function isFolderPermissionError(text: string): boolean {
  return text.includes(NEEDS_ALLOW);
}

/** Connected folders that cannot be read until the user presses Allow. */
export function foldersToAllow(folders: FolderSource[]): FolderSource[] {
  return folders.filter((f) => f.permission !== 'granted');
}

export async function requestFolderPermission(f: FolderSource): Promise<boolean> {
  if (f.kind !== 'handle' || !f.handle) return true;
  const res = await (f.handle as PermHandle).requestPermission?.({ mode: 'read' });
  return res === 'granted';
}

// ---------- reading ----------
export interface FileEntry {
  path: string;
  kind: 'file' | 'dir';
  size?: number;
}

function splitPath(path: string) {
  return path.replace(/\\/g, '/').split('/').map((p) => p.trim()).filter((p) => p && p !== '.');
}

/** macOS stores Korean (and accented) names decomposed, while typed paths arrive composed: compare them normalized. */
function sameName(a: string, b: string) {
  return a.normalize('NFC') === b.normalize('NFC');
}

/** The folder a path's first segment names: exact, then Unicode-normalized, then case-insensitive. */
export function matchFolder(folders: readonly FolderSource[], name: string): FolderSource | undefined {
  return (
    folders.find((x) => x.name === name) ??
    folders.find((x) => sameName(x.name, name)) ??
    folders.find((x) => x.name.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase())
  );
}

function findFolder(folders: FolderSource[], name: string) {
  const f = matchFolder(folders, name);
  if (!f) throw new Error(`Folder "${name}" is not connected. Connected folders: ${folders.map((x) => x.name).join(', ') || '(none)'}`);
  if (f.permission !== 'granted') throw new Error(folderPermissionText(f.name));
  return f;
}

/** The entry name as stored on disk: `name` itself, or the one that only differs in Unicode form. */
async function storedName(dir: FileSystemDirectoryHandle, name: string, kind: 'file' | 'directory'): Promise<string> {
  for await (const h of (dir as PermHandle).values()) {
    if (h.kind === kind && sameName(h.name, name)) return h.name;
  }
  return name;
}

async function dirHandleAt(root: FileSystemDirectoryHandle, parts: string[]) {
  let dir = root;
  for (const p of parts) {
    dir = await dir.getDirectoryHandle(p).catch(async () => dir.getDirectoryHandle(await storedName(dir, p, 'directory')));
  }
  return dir;
}

/** Lists entries under "Folder/sub/dir" (recursive up to `limit` entries). */
export async function listFiles(folders: FolderSource[], path = '', recursive = true, limit = 300): Promise<FileEntry[]> {
  const parts = splitPath(path);
  if (!parts.length) {
    // No path: list every connected folder's contents.
    const all: FileEntry[] = [];
    for (const f of folders) {
      all.push({ path: f.name, kind: 'dir' });
      if (f.permission === 'granted') all.push(...(await listFiles(folders, f.name, recursive, Math.max(20, Math.floor(limit / folders.length)))));
    }
    return all.slice(0, limit);
  }
  const folder = findFolder(folders, parts[0]);
  const sub = parts.slice(1);
  const out: FileEntry[] = [];

  if (folder.kind === 'memory') {
    const prefix = sub.length ? sub.join('/') + '/' : '';
    const dirs = new Set<string>();
    for (const [p, file] of folder.files!) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const segs = rest.split('/');
      if (!recursive && segs.length > 1) {
        dirs.add(segs[0]);
        continue;
      }
      for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
      out.push({ path: `${folder.name}/${p}`, kind: 'file', size: file.size });
    }
    for (const d of dirs) out.push({ path: `${folder.name}/${prefix}${d}`, kind: 'dir' });
  } else {
    const start = await dirHandleAt(folder.handle!, sub);
    const queue: [FileSystemDirectoryHandle, string][] = [[start, [folder.name, ...sub].join('/')]];
    while (queue.length && out.length < limit) {
      const [dir, base] = queue.shift()!;
      for await (const h of (dir as PermHandle).values()) {
        if (IGNORED_DIRS.has(h.name)) continue;
        const p = `${base}/${h.name}`;
        if (h.kind === 'directory') {
          out.push({ path: p, kind: 'dir' });
          if (recursive) queue.push([h as FileSystemDirectoryHandle, p]);
        } else {
          const file = await (h as FileSystemFileHandle).getFile();
          out.push({ path: p, kind: 'file', size: file.size });
        }
        if (out.length >= limit) break;
      }
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out.slice(0, limit);
}

export async function getFile(folders: FolderSource[], path: string): Promise<File> {
  const parts = splitPath(path);
  if (parts.length < 2) throw new Error(`"${path}" is not a file path. Use "FolderName/relative/path.ext".`);
  const folder = findFolder(folders, parts[0]);
  const rel = parts.slice(1);
  if (folder.kind === 'memory') {
    const wanted = rel.join('/');
    const f = folder.files!.get(wanted) ?? [...folder.files!].find(([p]) => sameName(p, wanted))?.[1];
    if (!f) throw new Error(`File not found: ${path}`);
    return f;
  }
  const dir = await dirHandleAt(folder.handle!, rel.slice(0, -1));
  const fileName = rel[rel.length - 1];
  const fh = await dir.getFileHandle(fileName).catch(async () => dir.getFileHandle(await storedName(dir, fileName, 'file'))).catch(() => {
    throw new Error(`File not found: ${path}`);
  });
  return fh.getFile();
}

export function isImageFile(name: string) {
  return IMAGE_EXT.test(name);
}

export async function isProbablyText(file: File) {
  if (TEXT_EXT.test(file.name) || file.type.startsWith('text/')) return true;
  if (IMAGE_EXT.test(file.name)) return false;
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  return !head.includes(0);
}

const READ_CHUNK = 1 << 20;

/**
 * maxChars characters of a text file from `offset`, decoded piece by piece: only what is needed
 * to reach the end of that range is read, and nothing before `offset` is kept, so a large log
 * does not have to fit in memory. `total` (characters) is known only once the end was reached.
 */
export async function readTextFile(file: File, offset = 0, maxChars = 20000): Promise<{ text: string; total?: number; more: boolean; nextOffset?: number }> {
  const decoder = new TextDecoder();
  let seen = 0;
  let bytes = 0;
  let out = '';
  // One character past the range tells whether there is more.
  while (bytes < file.size && out.length <= maxChars) {
    const buf = await file.slice(bytes, bytes + READ_CHUNK).arrayBuffer();
    bytes += buf.byteLength;
    const piece = decoder.decode(buf, { stream: bytes < file.size });
    const from = Math.max(0, offset - seen);
    if (from < piece.length) out += piece.slice(from, from + maxChars + 1 - out.length);
    seen += piece.length;
  }
  const atEnd = bytes >= file.size;
  const more = out.length > maxChars || !atEnd;
  return { text: out.slice(0, maxChars), total: atEnd && out.length <= maxChars ? seen : undefined, more, nextOffset: more ? offset + maxChars : undefined };
}

export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function formatSize(n?: number) {
  if (n == null) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
