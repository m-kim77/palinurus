import type { SessionFieldType } from '../native/session-values';

export const PERSONAL_META_KEY = 'personalMetadata';
export const PERSONAL_TYPES: SessionFieldType[] = ['text', 'name', 'phone', 'email', 'address', 'date', 'number'];

export interface PersonalMeta {
  id: string;
  label: string;
  group: string;
  type: SessionFieldType;
  aiVisible: boolean;
}

export interface PersonalField extends PersonalMeta {
  allowedOrigins?: string[];
  value: string;
  updatedAt: string;
}

export function personalMeta({ id, label, group, type, aiVisible }: PersonalMeta): PersonalMeta {
  return { id, label, group, type, aiVisible: aiVisible === true };
}

/** UUIDv7 uses a 48-bit millisecond timestamp and 74 random bits. */
function uuidV7(now: number): string {
  const stamp = now.toString(16).padStart(12, '0');
  return stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7' + crypto.randomUUID().slice(15);
}

export function newPersonalField(input: Pick<PersonalField, 'label' | 'group' | 'type' | 'value'> & Partial<Pick<PersonalField, 'id' | 'aiVisible'>>): PersonalField {
  const now = Date.now();
  return {
    id: input.id ?? uuidV7(now),
    label: input.label.trim(),
    group: input.group.trim(),
    type: input.type,
    value: input.value,
    aiVisible: input.aiVisible === true,
    updatedAt: new Date(now).toISOString(),
  };
}

/** Shared across clients while this panel lives. Personal masking is for text only. */
export const personalTextSecrets = new Set<string>();

export function globallyMasked({ type, value }: Pick<PersonalField, 'type' | 'value'>): boolean {
  return type === 'phone' || type === 'email' || ((type === 'address' || type === 'text') && Array.from(value).length >= 8);
}

/** Never let a page echo escape while a fresh panel cannot reconstruct an active text mask. */
export const personalMasksByTab = new Map<number, Map<string, Set<string>>>();
export const missingPersonalIds = new Set<string>();
export function clearPersonalMasks() {
  personalTextSecrets.clear();
  personalMasksByTab.clear();
  missingPersonalIds.clear();
}
export const MASKS_UNAVAILABLE = 'Personal data on the page cannot be masked yet. Unlock the vault in Settings to restore protection, or close the affected tab if a field was removed.';

/** Include common display and transport formats before URL/JSON/snapshot expansion. */
export function personalMaskVariants({ value, type }: { value: string; type?: SessionFieldType }): Set<string> {
  const variants = new Set([value]);
  const raw = value.trim();
  if (type === 'email') variants.add(raw.toLowerCase());
  if (type !== 'phone') return variants;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7) return variants;
  variants.add(digits);
  const separators = ['-', ' ', '.'];
  const groups = raw.split(/[\s.()-]+/).filter(Boolean);
  for (const sep of separators) variants.add(groups.join(sep));

  // Korean domestic numbers drop the trunk zero after the country code.
  const local = digits.replace(/^820?(?=[1-9]\d{7,9}$)/, '0');
  const prefix = local.startsWith('02') ? 2 : 3;
  if (!local.startsWith('0') || ![7, 8].includes(local.length - prefix)) return variants;
  const parts = [local.slice(0, prefix), local.slice(prefix, -4), local.slice(-4)];
  for (const sep of ['', ...separators]) {
    const national = parts.join(sep);
    variants.add(national);
    for (const countrySep of ['', ' ', sep]) {
      variants.add('+82' + countrySep + national.slice(1));
      variants.add('82' + countrySep + national.slice(1));
    }
  }
  return variants;
}
