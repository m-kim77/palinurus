/**
 * Session-scoped in-memory screenshot captures (`@captures/<name>`), kept in the
 * side panel per client so models can capture a page and upload it via
 * `upload_file` without needing disk write permissions or colliding with a
 * user's local "Captures" folder.
 *
 * Cleared when a chat resets (`New chat`) or an MCP client disconnects.
 */
import type { FileEntry } from './store';

export const CAPTURES_DIR = '@captures';
export const MAX_CAPTURES_PER_CLIENT = 20;
export const MAX_CAPTURE_BYTES = 10 * 1024 * 1024; // 10 MB per capture
const MAX_NAME_LENGTH = 120;

const ALLOWED_EXT_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

type ClientKey = string;
const clientKeyOf = (client?: string): ClientKey => client ?? '';

// Map<clientKey, Map<normalizedLowerName, File>>
const store = new Map<ClientKey, Map<string, File>>();

function bucketFor(client?: string): Map<string, File> | undefined {
  return store.get(clientKeyOf(client));
}

function normKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

export interface ValidatedName {
  name: string;
  mime: string;
}

/**
 * Validates a `save_as` filename:
 * - No path separators (`/` or `\`), no `..`, no leading `.`, no control characters
 * - Extension must be `.jpg`, `.jpeg`, or `.png`
 */
export function validateCaptureName(raw: unknown): { ok: true; value: ValidatedName } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'save_as must be a filename string like "proof.jpg" or "page.png".' };
  }
  const name = raw.trim().normalize('NFC');
  if (!name) {
    return { ok: false, error: 'save_as cannot be empty. Provide a filename like "proof.jpg".' };
  }
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, error: `save_as is too long (max ${MAX_NAME_LENGTH} characters).` };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, error: 'save_as cannot contain control characters.' };
  }
  if (name.includes('/') || name.includes('\\') || name.includes('..')) {
    return { ok: false, error: 'save_as must be a plain filename without "/", "\\", or "..".' };
  }
  if (name.startsWith('.')) {
    return { ok: false, error: 'save_as cannot start with ".". Use a name like "proof.jpg".' };
  }
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  const mime = ALLOWED_EXT_MIME[ext];
  if (!mime) {
    return { ok: false, error: 'save_as must end with .jpg, .jpeg, or .png.' };
  }
  return { ok: true, value: { name, mime } };
}

function decodeDataUrl(dataUrl: string): { mime: string; bytes: Uint8Array } {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(dataUrl);
  if (!match) throw new Error('Screenshot data is not a valid base64 data URL.');
  const mime = match[1].toLowerCase();
  const bin = atob(match[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { mime, bytes };
}

async function transcodeIfNeeded(bytes: Uint8Array, fromMime: string, wantMime: string): Promise<{ bytes: Uint8Array; mime: string }> {
  if (fromMime === wantMime) return { bytes, mime: wantMime };
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
    throw new Error(`Cannot convert ${fromMime} screenshot to ${wantMime} in this environment. Use the matching extension instead.`);
  }
  const srcBlob = new Blob([bytes as BlobPart], { type: fromMime });
  const bmp = await createImageBitmap(srcBlob);
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(`Could not initialize 2D canvas to convert screenshot to ${wantMime}.`);
    }
    ctx.drawImage(bmp, 0, 0);
    const outBlob = await canvas.convertToBlob({ type: wantMime, quality: wantMime === 'image/jpeg' ? 0.92 : undefined });
    if (outBlob.type && outBlob.type.toLowerCase() !== wantMime) {
      throw new Error(`Canvas encoded screenshot as ${outBlob.type} instead of ${wantMime}.`);
    }
    return { bytes: new Uint8Array(await outBlob.arrayBuffer()), mime: wantMime };
  } finally {
    bmp.close();
  }
}

function refusalFor(bucket: Map<string, File> | undefined, nk: string, name: string): { ok: false; error: string } | undefined {
  if (bucket?.has(nk)) {
    return { ok: false, error: `A capture named "${CAPTURES_DIR}/${name}" already exists in this session. Choose a different save_as filename (existing captures are not overwritten).` };
  }
  if (bucket && bucket.size >= MAX_CAPTURES_PER_CLIENT) {
    return { ok: false, error: `Session capture limit reached (${MAX_CAPTURES_PER_CLIENT} captures). Start a new session to clear captures.` };
  }
  return undefined;
}

export async function saveCapture(
  client: string | undefined,
  rawName: unknown,
  dataUrl: string,
): Promise<{ ok: true; path: string; size: number } | { ok: false; error: string }> {
  const checked = validateCaptureName(rawName);
  if (!checked.ok) return checked;
  const { name, mime: wantMime } = checked.value;

  const key = clientKeyOf(client);
  const nk = normKey(name);
  const early = refusalFor(store.get(key), nk, name);
  if (early) return early;

  let decoded: { mime: string; bytes: Uint8Array };
  try {
    decoded = decodeDataUrl(dataUrl);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  let encoded: { bytes: Uint8Array; mime: string };
  try {
    encoded = await transcodeIfNeeded(decoded.bytes, decoded.mime, wantMime);
  } catch (e) {
    return { ok: false, error: `Failed to convert capture "${name}": ${(e as Error).message}` };
  }
  if (encoded.bytes.byteLength > MAX_CAPTURE_BYTES) {
    return {
      ok: false,
      error: `Capture "${name}" is too large (${Math.round(encoded.bytes.byteLength / (1024 * 1024))} MB; limit ${Math.round(MAX_CAPTURE_BYTES / (1024 * 1024))} MB).`,
    };
  }

  // The conversion above awaits, so another save for this session may have stored the same name or
  // filled the last slot meanwhile: check again right before storing (existing captures are never overwritten).
  const late = refusalFor(store.get(key), nk, name);
  if (late) return late;
  let bucket = store.get(key);
  if (!bucket) {
    bucket = new Map();
    store.set(key, bucket);
  }
  const file = new File([encoded.bytes as BlobPart], name, { type: encoded.mime, lastModified: Date.now() });
  bucket.set(nk, file);
  return { ok: true, path: `${CAPTURES_DIR}/${name}`, size: file.size };
}

export function isCapturesPath(path: string): boolean {
  const segs = path.replace(/\\/g, '/').split('/').map((s) => s.trim()).filter((s) => s && s !== '.');
  return segs.length > 0 && segs[0].toLowerCase() === CAPTURES_DIR;
}

export function hasCaptures(client?: string): boolean {
  const b = bucketFor(client);
  return !!b && b.size > 0;
}

export function listCaptureEntries(client?: string): FileEntry[] {
  const b = bucketFor(client);
  if (!b || b.size === 0) return [];
  const entries: FileEntry[] = [];
  for (const file of b.values()) {
    entries.push({ path: `${CAPTURES_DIR}/${file.name}`, kind: 'file', size: file.size });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

export function getCaptureFile(client: string | undefined, path: string): File {
  const segs = path.replace(/\\/g, '/').split('/').map((s) => s.trim()).filter((s) => s && s !== '.');
  if (segs.length !== 2 || segs[0].toLowerCase() !== CAPTURES_DIR) {
    throw new Error(`Invalid capture path "${path}". Use "${CAPTURES_DIR}/<filename>".`);
  }
  const file = bucketFor(client)?.get(normKey(segs[1]));
  if (!file) throw new Error(`File not found: ${path}`);
  return file;
}

export interface CopiedCapture {
  /** The path in the source client's captures. */
  from: string;
  /** The path it has in the target's captures (renamed when the name was taken). */
  path: string;
}

/** `name.png` taken: `name-2.png`, `name-3.png`… (never an overwrite). */
function freeName(name: string, taken: Map<string, File>): string {
  if (!taken.has(normKey(name))) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}${ext}`;
    if (!taken.has(normKey(candidate))) return candidate;
  }
}

/**
 * Copies every capture of `from` into `to`'s captures under a name no capture of `to` has (a file of
 * `to` is never overwritten). Stops at the per-client limit; `skipped` counts what did not fit.
 */
export function copyCaptures(from: string, to: string): { copied: CopiedCapture[]; skipped: number } {
  const source = bucketFor(from);
  const copied: CopiedCapture[] = [];
  if (!source || source.size === 0 || from === to) return { copied, skipped: 0 };
  let target = store.get(clientKeyOf(to));
  let skipped = 0;
  for (const file of [...source.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if ((target?.size ?? 0) >= MAX_CAPTURES_PER_CLIENT) {
      skipped += 1;
      continue;
    }
    if (!target) {
      target = new Map();
      store.set(clientKeyOf(to), target);
    }
    const name = freeName(file.name, target);
    target.set(normKey(name), new File([file], name, { type: file.type, lastModified: file.lastModified }));
    copied.push({ from: `${CAPTURES_DIR}/${file.name}`, path: `${CAPTURES_DIR}/${name}` });
  }
  return { copied, skipped };
}

export function forgetCaptures(client?: string): void {
  store.delete(clientKeyOf(client));
}

export function clearAllCaptures(): void {
  store.clear();
}
