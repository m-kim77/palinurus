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

/** A saved edit keeps the sites the user allowed only while the value itself is unchanged. */
export function editedPersonalField(original: PersonalField | undefined, edited: PersonalField): PersonalField {
  const next = newPersonalField(edited);
  const kept = original && original.value === edited.value ? original.allowedOrigins : undefined;
  return kept?.length ? { ...next, allowedOrigins: [...kept] } : next;
}

/** Switches one site back to "ask before filling". */
export function withoutAllowedOrigin(field: PersonalField, origin: string): PersonalField {
  const { allowedOrigins, ...rest } = field;
  const remaining = (allowedOrigins ?? []).filter(o => o !== origin);
  return remaining.length ? { ...rest, allowedOrigins: remaining } : rest;
}

/** Shared across clients while this panel lives. Personal masking is for text only. */
export const personalTextSecrets = new Set<string>();

export function globallyMasked({ type, value }: Pick<PersonalField, 'type' | 'value'>): boolean {
  return type === 'phone' || type === 'email' || ((type === 'address' || type === 'text') && Array.from(value).length >= 8);
}

/** Never let a page echo escape while a fresh panel cannot reconstruct an active text mask. */
export const personalMasksByTab = new Map<number, Map<string, Set<string>>>();
/**
 * What the panel could not restore of its masks. An entry made by missingOnTab belongs to one tab's
 * document; any other entry (a vault field that cannot be read, a failed restore) has no known
 * scope, so it holds back every run. See masksMissingFor.
 */
export const missingPersonalIds = new Set<string>();
const TAB_ENTRY = 'tab:';
/** The entry for a failure known to concern only `tabId`'s document. */
export const missingOnTab = (tabId: number) => `${TAB_ENTRY}${tabId}`;
/** Whether a run working in `tabIds` must be held back: an entry of unknown scope, or one of its own tabs. */
export function masksMissingFor(tabIds: Iterable<number>): boolean {
  if (!missingPersonalIds.size) return false;
  const own = new Set([...tabIds].map(missingOnTab));
  for (const id of missingPersonalIds) if (!id.startsWith(TAB_ENTRY) || own.has(id)) return true;
  return false;
}
/** Globally-masked variants of every value filled through fill_personal, by owning MCP session.
 * They outlive documents: a confirmation page or a recorded POST body still holds the value.
 * They end with the session (releasePersonalSessionMasks) or when the panel closes. */
export const personalSessionMasks = new Map<string, Set<string>>();

function rebuildTextSecrets() {
  personalTextSecrets.clear();
  for (const variants of personalSessionMasks.values()) for (const v of variants) personalTextSecrets.add(v);
  for (const masks of personalMasksByTab.values()) for (const variants of masks.values()) for (const v of variants) personalTextSecrets.add(v);
}

export function retainPersonalSessionMasks(owner: string, variants: Iterable<string>) {
  personalSessionMasks.set(owner, new Set([...personalSessionMasks.get(owner) ?? [], ...variants]));
  for (const v of variants) personalTextSecrets.add(v);
}

/** The session ended: its values stop being masked, other sessions keep theirs. */
export function releasePersonalSessionMasks(owner: string) {
  if (!personalSessionMasks.delete(owner)) return;
  rebuildTextSecrets();
}

/** Forget what was learned from documents; session-lifetime masks stay. */
export function clearDocumentMasks() {
  personalMasksByTab.clear();
  missingPersonalIds.clear();
  rebuildTextSecrets();
}

/** Forget everything, as a closed panel does. */
export function clearPersonalMasks() {
  personalSessionMasks.clear();
  clearDocumentMasks();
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
