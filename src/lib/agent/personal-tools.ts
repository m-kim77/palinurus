import { listSessionValues, setSessionValues } from '../native/session-values';
import type { ToolCategory } from '../native/protocol';
import type { ToolDef } from '../providers/types';
import { globallyMasked, newPersonalField, PERSONAL_TYPES, personalMeta, type PersonalField } from '../vault/personal';
import { getVaultStatus, isAllowedSecretOrigin, listPersonalMetadata, loadPersonalFields, normalizeOrigin, touchVaultActivity, updatePersonalFields, type VaultStatus } from '../vault/store';
import { SAVED_INFO_LOCKED_TEXT, savedInfoLocked } from './saved-info-lock';
import { rememberPersonalMask } from './personal-masks';
import { siteRefusal } from './sites';
import type { ToolContext, ToolOutput } from './tools';

export const PERSONAL_TOOLS: (ToolDef & { category: ToolCategory })[] = [
  {
    name: 'list_personal', category: 'read',
    description: 'List the user’s personal field metadata (id, label, group, type and aiVisible), including this session. No values. Use id as field_id.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'fill_personal', category: 'action',
    description: 'Fill personal fields directly into regular inputs without submitting or returning values. Use current refs and IDs from list_personal or ask_user_info. Screenshots may reveal values.',
    parameters: { type: 'object', required: ['fields'], properties: {
      fields: { type: 'array', items: { type: 'object', required: ['ref', 'field_id'], properties: { ref: { type: 'integer' }, field_id: { type: 'string' } } } },
    } },
  },
  {
    name: 'ask_user_info', category: 'ask_user',
    description: 'Ask once in the side panel for ALL missing personal details, explaining why each is needed. Returns field IDs for fill_personal. Never ask for passwords, payment, account or national ID numbers, CAPTCHA or verification codes.',
    parameters: { type: 'object', required: ['items'], properties: {
      items: { type: 'array', items: { type: 'object', required: ['label', 'type', 'why'], properties: {
        label: { type: 'string' }, type: { type: 'string', enum: PERSONAL_TYPES }, group: { type: 'string' }, why: { type: 'string' },
      } } },
    } },
  },
];

const GLOBAL_MASK_NOTE = 'masked in snapshots, page text, network bodies and console output on every page and tab until this AI session ends or the side panel closes.';
const FIELD_MASK_NOTE = 'masked in the filled field only, and only while this page stays loaded; the site may show it elsewhere.';

type Question = Pick<PersonalField, 'label' | 'type' | 'group'> & { why: string };
export interface PersonalRequest {
  items: Question[];
  status: VaultStatus;
  defaultSave: boolean;
  initialAnswers?: PersonalAnswer['answers'];
  /** The one origin the answers will be allowed on without asking again; absent grants nothing. */
  site?: string;
}
export interface PersonalAnswer {
  save: boolean;
  answers: { value: string; aiVisible?: boolean }[];
}
export type PersonalAudit =
  | { action: 'ask_user_info'; labels: string[] }
  | { action: 'fill_personal'; field_id: string; site: string };

export type FillPrompt = Pick<PersonalField, 'label' | 'group'> & { site: string };
export interface PersonalAccess {
  /** Null declines the batch. Each true remembers that row's field/origin pair. */
  confirmFill: (rows: FillPrompt[]) => Promise<boolean[] | null>;
  audit: (event: PersonalAudit) => void;
  ask: (request: PersonalRequest) => Promise<PersonalAnswer | null>;
  current: () => boolean;
  sessionId: string;
}

function batch(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.length || value.length > 30 || value.some(v => !v || typeof v !== 'object')) {
    throw new Error('Provide 1–30 items in a single request.');
  }
  return value;
}

// A supported type such as "text" must not turn a clearly sensitive prompt into a personal card.
const MANUAL_ONLY = /passw(or)?d|passphrase|passcode|captcha|\b(otp|pin|cvv\d?|cvc\d?|ssn|iban)\b|(?:verification|security).?code|(?:card|bank.?account|account).?(?:number|no\b|num\b|digits|expir)|(?:number|digits)\s+(?:on|of)\s+(?:the\s+|your\s+|my\s+)?card|(?:credit|debit).?card|routing.?number|national.?id|신용.?카드|체크.?카드|보안.?코드|유효.?기간|비밀.?번호|카드.?번호|계좌.?번호|주민.?등록.?번호|주민.?번호|인증.?번호|인증.?코드|캡차/i;

function question({ label, group = '', type, why }: Record<string, unknown>): Question {
  if (typeof label !== 'string' || !label.trim() || typeof group !== 'string' || typeof why !== 'string' || !why.trim() ||
      !PERSONAL_TYPES.includes(type as Question['type'])) throw new Error('Each item needs a label, a supported type and a reason (why).');
  if (MANUAL_ONLY.test(label) || MANUAL_ONLY.test(why)) throw new Error('This step needs manual input from the user.');
  return { label: label.trim(), group: group.trim(), type: type as Question['type'], why: why.trim() };
}

async function sessionFields(sessionId: string): Promise<PersonalField[]> {
  const entries = await listSessionValues();
  return Object.entries(entries).flatMap(([id, entry]) => entry.owner === sessionId && entry.type && entry.label
    ? [{ ...entry, id, label: entry.label, type: entry.type, group: entry.group ?? '' }] : []);
}

/** Origin of the client's current tab, only when a secret may be filled there and the site limit allows it. */
async function currentSite(ctx: ToolContext): Promise<string | undefined> {
  const url = (await Promise.resolve().then(() => ctx.browser.tab()).catch(() => undefined))?.url;
  const origin = url ? normalizeOrigin(url) : '';
  if (!origin || !isAllowedSecretOrigin(origin)) return undefined;
  if (ctx.sites && siteRefusal(origin, ctx.sites)) return undefined;
  return origin;
}

export async function runPersonal(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  if (savedInfoLocked(ctx)) return { text: SAVED_INFO_LOCKED_TEXT, error: true };
  const access = ctx.personal;
  if (!access || ctx.unattended || ctx.readOnly) throw new Error('Personal information is unavailable in this run.');
  const check = () => {
    ctx.signal?.throwIfAborted();
    if (savedInfoLocked(ctx)) throw new Error(SAVED_INFO_LOCKED_TEXT);
    if (!access.current()) throw new Error('Personal information access ended.');
  };
  check();
  if (name === 'list_personal') {
    const fields = [...await listPersonalMetadata(), ...(await sessionFields(access.sessionId)).map(personalMeta)];
    check();
    return { text: JSON.stringify(fields) };
  }
  const declined = { error: true, declined: true, text: 'The user cancelled the personal information request.' };
  if (name === 'ask_user_info') {
    const items = batch(args.items).map(question);
    const status = await getVaultStatus();
    check();
    access.audit({ action: 'ask_user_info', labels: items.map(i => i.label) });
    const site = await currentSite(ctx);
    check();
    let request: PersonalRequest = { items, status, defaultSave: status === 'unlocked', ...(site ? { site } : {}) };
    let answer: PersonalAnswer | null;
    while (true) {
      answer = await access.ask(request);
      check();
      if (!answer) return declined;
      if (!answer.save) break;

      const now = await getVaultStatus();
      check();
      if (now === 'unlocked') break;
      if (!ctx.unlockVault) return declined;
      const unlocked = await ctx.unlockVault(now === 'empty' ? 'setup' : 'personal');
      check();
      if (unlocked) break;
      request = { ...request, status: now, defaultSave: answer.save, initialAnswers: answer.answers };
    }
    const { save, answers } = answer;
    const fields = items.map((item, i) => {
      const a = answers[i];
      if (!a?.value.trim()) throw new Error('Missing personal information.');
      const field = newPersonalField({ ...item, value: a.value, aiVisible: a.aiVisible === true });
      return site ? { ...field, allowedOrigins: [site] } : field;
    });
    if (save) {
      await updatePersonalFields(current => { check(); return [...current, ...fields]; });
    } else {
      await setSessionValues(fields, access.sessionId, check);
    }
    check();
    const ids = fields.map(f => ({ field_id: f.id, label: f.label, ...(f.aiVisible ? { value: f.value } : {}) }));
    return { text: JSON.stringify({ fields: ids, next: 'Use fill_personal with these field IDs.' }) };
  }
  if (name !== 'fill_personal') throw new Error('Unknown personal information tool.');
  const requests = batch(args.fields).map(({ ref, field_id }) => {
    if (typeof ref !== 'number' || !Number.isSafeInteger(ref) || ref < 1 || typeof field_id !== 'string' || !field_id) throw new Error('Each field needs a ref and field_id.');
    return { ref, id: field_id };
  });
  const session = await sessionFields(access.sessionId);
  const needVault = requests.some(r => !session.some(f => f.id === r.id));
  const browser = ctx.browser;
  const targets = [];
  for (const request of requests) {
    const info = await browser.refOriginInfo(request.ref);
    if (!info?.ok || !info.origin || !isAllowedSecretOrigin(info.origin) || info.inputType === 'password') throw new Error('Use an ordinary field on a secure page.');
    // The user allows a site, not wherever its form sends the value: the same rule as a saved secret.
    if (info.formActionError) throw new Error(info.formActionError);
    if (ctx.sites && siteRefusal(info.origin, ctx.sites)) throw new Error('The target is outside the allowed sites.');
    targets.push({ ...request, site: info.origin, documentId: info.documentId });
  }
  if (needVault && await getVaultStatus() === 'locked') {
    if (!(await ctx.unlockVault?.('personal', [...new Set(targets.map(t => t.site))].join(', ')))) return declined;
  }
  check();
  const saved = needVault ? await loadPersonalFields() : null;
  const available = [...session, ...(saved ?? [])];
  const plan = targets.map(t => {
    const field = available.find(f => f.id === t.id);
    if (!field) throw new Error('Unknown or unavailable field. Call list_personal again.');
    if (MANUAL_ONLY.test(field.label)) throw new Error('This step needs manual input from the user.');
    if (globallyMasked(field) && field.value.length < 3) throw new Error('The value is too short for safe masking.');
    return { ...t, field };
  });
  const pending = plan.filter(({ field, site }) => !field.allowedOrigins?.includes(site));
  check();
  if (pending.length) {
    const remember = await access.confirmFill(pending.map(({ field: { label, group }, site }) => ({ label, group, site })));
    check();
    if (!remember) return { error: true, declined: true, text: 'The user declined. No personal fields were filled.' };

    // Revalidate after the human wait. A grant must never follow an edit, deletion or session change.
    const grants = new Map<string, string[]>();
    pending.forEach(({ id, site }, i) => {
      if (remember[i]) grants.set(id, [...grants.get(id) ?? [], site]);
    });
    const verify = (current: PersonalField[], previous: PersonalField[]) => {
      check();
      for (const { field } of plan) {
        if (!previous.includes(field)) continue;
        const now = current.find(f => f.id === field.id);
        if (!now || now.updatedAt !== field.updatedAt || now.value !== field.value || now.label !== field.label ||
            now.type !== field.type || now.group !== field.group || JSON.stringify(now.allowedOrigins) !== JSON.stringify(field.allowedOrigins)) {
          throw new Error('Personal information changed. Request approval again.');
        }
      }
    };
    const grant = (f: PersonalField) => grants.has(f.id)
      ? { ...f, allowedOrigins: [...new Set([...(f.allowedOrigins ?? []), ...grants.get(f.id)!])] } : f;
    const fresh = await sessionFields(access.sessionId);
    verify(fresh, session);
    if (saved) {
      if (saved.some(f => grants.has(f.id))) {
        await updatePersonalFields(current => { verify(current, saved); return current.map(grant); });
      } else verify(await loadPersonalFields() ?? [], saved);
    }
    const updates = fresh.filter(f => grants.has(f.id)).map(grant);
    if (updates.length) await setSessionValues(updates, access.sessionId, check);
  }
  if (saved) await touchVaultActivity();
  const lines = [];
  for (const { ref, site, field, documentId } of plan) {
    if (ctx.sites && siteRefusal((await browser.tab()).url ?? '', ctx.sites)) throw new Error('The page is outside the allowed sites.');
    check();
    const global = globallyMasked(field);
    if (!documentId) throw new Error('The page changed. Get fresh refs.');
    if (global) {
      await rememberPersonalMask(browser.tabId, documentId, field, session.includes(field), access.sessionId);
      check();
    }
    try {
      await browser.fillSaved(ref, field.value, { requirePassword: false, allowedOrigins: [site], personal: true, documentId });
    } catch {
      throw new Error(`Could not fill [${ref}]. Check the page before continuing. Screenshots are not masked.`);
    }
    access.audit({ action: 'fill_personal', field_id: field.id, site });
    lines.push(`[${ref}] ${field.label}: ${global ? GLOBAL_MASK_NOTE : FIELD_MASK_NOTE}`);
  }
  return { text: [...lines, 'Screenshots are not masked. Read only necessary elements.'].join('\n') };
}
