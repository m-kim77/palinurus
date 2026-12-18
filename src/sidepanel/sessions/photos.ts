// Photos attached to a CLI session (session-screen §4.3). Pure: the file read and the helper call live in the tab.
import { t } from '../../lib/i18n';
import { MAX_ATTACH_BASE64_LENGTH, type AttachMime } from '../../lib/native/protocol';

export const MAX_SESSION_PHOTOS = 4;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const PHOTO_MIMES: readonly AttachMime[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** A photo the helper saved in the session's temp folder. `url` previews the original file in the panel only. */
export interface SessionPhoto {
  id: string;
  name: string;
  /** Where the helper saved it; only ever sent back to remove it. */
  path: string;
  url: string;
}

export const isPhotoMime = (type: string): type is AttachMime => (PHOTO_MIMES as readonly string[]).includes(type);

/** Why a file cannot be attached now, or undefined when it can. */
export function photoRefusal(file: { type: string; size: number }, attachedCount: number): string | undefined {
  if (attachedCount >= MAX_SESSION_PHOTOS) return t(`사진은 한 번에 ${MAX_SESSION_PHOTOS}장까지 넣을 수 있습니다`, `You can attach up to ${MAX_SESSION_PHOTOS} photos`);
  if (!isPhotoMime(file.type)) return t('png, jpeg, webp, gif 사진만 넣을 수 있습니다', 'Only png, jpeg, webp and gif photos can be attached');
  if (file.size > MAX_PHOTO_BYTES) return t('사진 한 장은 10 MB까지입니다', 'A photo can be at most 10 MB');
  return undefined;
}

/** The base64 text of the bytes (done in slices: one `fromCharCode` call with a whole photo overflows the stack). */
export function toBase64(bytes: Uint8Array): string {
  const SLICE = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += SLICE) bin += String.fromCharCode(...bytes.subarray(i, i + SLICE));
  const out = btoa(bin);
  if (out.length > MAX_ATTACH_BASE64_LENGTH) throw new Error('photo too large');
  return out;
}
