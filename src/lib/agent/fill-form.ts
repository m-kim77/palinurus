/**
 * fill_form, the pure part: checking the field list, the single call (type, select_option, click
 * or fill_saved) each field stands for, and the result lines. It fills; it never submits.
 */

export const FILL_FORM = { min: 1, max: 30 } as const;

export interface PlannedField {
  ref: number;
  /** Text for inputs and textareas, an option's text or value for a select, true/false for a checkbox or radio. */
  value?: string | boolean;
  /** The key of a saved vault entry, filled as fill_saved fills it. */
  saved?: string;
}

export type FieldsCheck = { ok: true; fields: PlannedField[] } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function refOf(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v;
  const m = typeof v === 'string' ? /^\s*\[?(\d+)\]?\s*$/.exec(v) : null;
  return m ? Number(m[1]) : undefined;
}

function readField(raw: unknown, vault: boolean): string | PlannedField {
  if (!isObject(raw)) return 'each field must be an object like { "ref": 3, "value": "Kim" }';
  const ref = refOf(raw.ref);
  if (ref == null) return 'needs ref (an element number from the latest snapshot)';
  if (typeof raw.saved === 'string' && raw.saved.trim()) {
    return vault ? { ref, saved: raw.saved.trim() } : 'saved values are not available (the vault is locked or has no entry for this site); give value instead';
  }
  if (raw.value === undefined || raw.value === null) return 'needs value';
  if (typeof raw.value === 'boolean' || typeof raw.value === 'string') return { ref, value: raw.value };
  if (typeof raw.value === 'number' && Number.isFinite(raw.value)) return { ref, value: String(raw.value) };
  return 'value must be text, a number or true/false';
}

/** Checks the whole list first: an invalid list fills nothing, and every problem is named by its field. */
export function validateFields(raw: unknown, opts: { vault: boolean }): FieldsCheck {
  if (!Array.isArray(raw)) return { ok: false, error: 'fill_form needs fields: an array of { ref, value }. Nothing was filled.' };
  if (raw.length < FILL_FORM.min) return { ok: false, error: 'fill_form needs at least 1 field. Nothing was filled.' };
  if (raw.length > FILL_FORM.max) return { ok: false, error: `fill_form takes at most ${FILL_FORM.max} fields (got ${raw.length}); split them into several calls. Nothing was filled.` };
  const read = raw.map((f) => readField(f, opts.vault));
  const problems = read.flatMap((r, i) => (typeof r === 'string' ? [`Field ${i + 1}: ${r}.`] : []));
  if (problems.length) return { ok: false, error: `Nothing was filled. ${problems.join(' ')}` };
  return { ok: true, fields: read as PlannedField[] };
}

/** What the page says about the element behind a ref (see BrowserController.fieldState). */
export type FieldMeta =
  | { found: false }
  | {
      found: true;
      tag: string;
      inputType: string;
      role: string;
      checked?: boolean;
      /** contenteditable. */
      editable?: boolean;
    };

export type FieldCall = { tool: 'type' | 'select_option' | 'click' | 'fill_saved'; args: Record<string, unknown> } | { already: string } | { error: string };

const TEXT_INPUT_TYPES = new Set(['', 'text', 'email', 'password', 'search', 'tel', 'url', 'number', 'date', 'datetime-local', 'month', 'week', 'time', 'color']);
const TOGGLES = new Set(['checkbox', 'radio']);
const NOT_FIELDS = new Set(['submit', 'button', 'reset', 'image', 'file', 'hidden', 'range']);

function wantsTicked(value: PlannedField['value']): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'true' ? true : v === 'false' ? false : undefined;
}

function toggleCall(field: PlannedField, meta: Extract<FieldMeta, { found: true }>, radio: boolean): FieldCall {
  const want = wantsTicked(field.value);
  if (want == null) return { error: `[${field.ref}] is a ${radio ? 'radio button' : 'checkbox'}: its value must be true or false` };
  if (meta.checked === want) return { already: want ? 'already ticked' : 'already unticked' };
  if (radio && !want) return { error: `[${field.ref}] is a radio button: it cannot be unticked; tick another option of the group instead` };
  return { tool: 'click', args: { ref: field.ref } };
}

/** The one call a field stands for, so it runs (and is recorded) exactly as that call would. */
export function fieldCall(field: PlannedField, meta: FieldMeta): FieldCall {
  if (!meta.found) return { error: `ref ${field.ref} not found on the current page; call get_page for fresh refs` };
  if (field.saved) return { tool: 'fill_saved', args: { ref: field.ref, key: field.saved } };
  const type = meta.inputType.toLowerCase();
  const role = meta.role.toLowerCase();
  if (meta.tag === 'select') return { tool: 'select_option', args: { ref: field.ref, option: String(field.value ?? '') } };
  if (meta.tag === 'input' && TOGGLES.has(type)) return toggleCall(field, meta, type === 'radio');
  if (!meta.tag.startsWith('input') && (role === 'checkbox' || role === 'switch' || role === 'radio')) return toggleCall(field, meta, role === 'radio');
  const textLike = meta.tag === 'textarea' || meta.editable || (meta.tag === 'input' && TEXT_INPUT_TYPES.has(type) && !NOT_FIELDS.has(type));
  if (textLike) return { tool: 'type', args: { ref: field.ref, text: String(field.value ?? ''), clear: true } };
  return { error: `[${field.ref}] is a <${meta.tag}${type ? ` type="${type}"` : ''}>, not a field fill_form can fill (use click or upload_file for it)` };
}

export type FieldStatus = 'done' | 'unchanged' | 'failed' | 'declined' | 'stopped' | 'not_run';

export interface FieldOutcome {
  ref: number;
  status: FieldStatus;
  detail: string;
}

const FIELD_WORD: Record<Exclude<FieldStatus, 'not_run'>, string> = { done: 'set', unchanged: 'unchanged', failed: 'failed', declined: 'declined', stopped: 'stopped by the user' };

export function fieldLines(outcomes: readonly FieldOutcome[]): string {
  return outcomes.map((o) => (o.status === 'not_run' ? `[${o.ref}] not tried` : `[${o.ref}] ${FIELD_WORD[o.status]} — ${o.detail}`)).join('\n');
}

/** The first line of fill_form's result. */
export function formatFillHead(outcomes: readonly FieldOutcome[]): string {
  const set = outcomes.filter((o) => o.status === 'done' || o.status === 'unchanged').length;
  const failed = outcomes.filter((o) => o.status === 'failed').length;
  const declined = outcomes.some((o) => o.status === 'declined');
  const stopped = outcomes.some((o) => o.status === 'stopped');
  const parts = [`fill_form: ${set} of ${outcomes.length} fields as asked`, failed ? `${failed} failed` : '', declined ? 'stopped where the user declined' : '', stopped ? 'stopped by the user' : ''].filter(Boolean);
  return `${parts.join('; ')}. fill_form pressed no submit button (a field's own change handler may still have acted: check the page).`;
}
