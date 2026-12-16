import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getVaultStatus, lockVault, resetVault, saveVaultEntries, setupVault, unlockVault, updateVaultEntries, updateVaultProfiles, loadVaultProfiles } from '../../src/lib/vault/store';
import { newPersonalField, PERSONAL_META_KEY } from '../../src/lib/vault/personal';
import { loadPersonalFields, updatePersonalFields, listPersonalMetadata } from '../../src/lib/vault/store';
import { clearSessionValues } from '../../src/lib/native/session-values';
import { clearPersonalMasks, personalTextSecrets } from '../../src/lib/vault/personal';
import { runPersonal, type PersonalAccess } from '../../src/lib/agent/personal-tools';
import type { ToolContext } from '../../src/lib/agent/tools';

function area() {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (key: string | string[]) => Object.fromEntries([key].flat().map(k => [k, structuredClone(data[k])])),
    set: async (items: Record<string, unknown>) => Object.assign(data, structuredClone(items)),
    remove: async (key: string | string[]) => { for (const k of [key].flat()) delete data[k]; },
  };
}
const local = area();
const session = area();
const documents = new Map<number, Record<string, unknown>>();
vi.stubGlobal('chrome', {
  storage: { local, session },
  tabs: { query: async () => [...documents.keys()].map(id => ({ id })) },
  scripting: { executeScript: async ({ target, func, args }: any) => {
    vi.stubGlobal('window', documents.get(target.tabId));
    return [{ result: func(...args ?? []), documentId: 'doc' }];
  } },
});
beforeEach(() => {
  clearPersonalMasks();
  documents.clear();
  documents.set(7, {});
  for (const a of [local, session]) for (const k of Object.keys(a.data)) delete a.data[k];
});
const pass = 'correct horse battery';
const mobile = { label: 'Mobile', type: 'phone' as const, group: 'Work', value: '+82-1234-9999' };

it('keeps personal values encrypted across login and identity writes, exposing only metadata while locked', async () => {
  const field = newPersonalField(mobile);
  expect(field.id).toMatch(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(field.aiVisible).toBe(false);
  await setupVault(pass);
  await updatePersonalFields(() => [field]);
  await saveVaultEntries([]);
  await updateVaultProfiles(() => [{ name: 'Pat' }]);
  await updateVaultEntries(() => []);
  await lockVault();
  expect(await loadPersonalFields()).toBeNull();
  expect(JSON.stringify(local.data)).not.toContain(field.value);
  const meta = [{ id: field.id, label: 'Mobile', group: 'Work', type: 'phone', aiVisible: false }];
  expect(local.data[PERSONAL_META_KEY]).toEqual(meta);
  expect(await listPersonalMetadata()).toEqual(meta);
  await expect(updatePersonalFields(() => [])).rejects.toThrow(/locked/);
  await unlockVault(pass);
  expect(await loadPersonalFields()).toEqual([field]);
  await updatePersonalFields(fields => fields.map(f => ({ ...f, label: 'Phone' })));
  expect((await listPersonalMetadata())[0].label).toBe('Phone');
  expect(await loadVaultProfiles()).toEqual([{ name: 'Pat' }]);
  await updatePersonalFields(() => []);
  expect(await listPersonalMetadata()).toEqual([]);
  await updatePersonalFields(() => [field]);
  await resetVault();
  expect(await getVaultStatus()).toBe('empty');
  expect(local.data[PERSONAL_META_KEY]).toBeUndefined();
});


const items = [{ label: 'Mobile', type: 'phone', why: 'Delivery' }, { label: 'Name', type: 'name', why: 'Contact' }];
function context(save?: boolean) {
  const confirmFill = vi.fn<PersonalAccess["confirmFill"]>(async () => []);
  const fillSaved = vi.fn(async () => {});
  const ask = vi.fn<PersonalAccess['ask']>(async request => ({
    save: save ?? request.defaultSave, answers: [{ value: mobile.value }, { value: 'Pat', aiVisible: true }],
  }));
  const unlock = vi.fn(async () => { await unlockVault(pass); return true; });
  const ctx: ToolContext = {
    folders: [], vision: false, personal: { confirmFill, sessionId: 'test', audit: vi.fn(), ask, current: () => true }, unlockVault: unlock,
    browser: {
      tabId: 7,
      tab: async () => ({ url: 'https://example.test' }),
      refOriginInfo: async () => ({ ok: true, origin: 'https://example.test', documentId: 'doc', tag: 'input', inputType: 'text' }),
      fillSaved,
    } as any,
  };
  return { ctx, ask, fillSaved, unlock, confirmFill };
}

it.each(['empty', 'locked', 'unlocked'] as const)('lists, asks in one batch and fills in the same call when %s', async status => {
  const { ctx, ask, fillSaved, unlock } = context(status === 'locked' ? true : undefined);
  if (status !== 'empty') await setupVault(pass);
  if (status === 'locked') await lockVault();
  expect(JSON.parse((await runPersonal('list_personal', {}, ctx)).text)).toEqual([]);
  const out = await runPersonal('ask_user_info', { items }, ctx);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ status, defaultSave: status === 'unlocked', items: expect.any(Array) }));
  expect(out.text).toContain('fill_personal');
  expect(out.text).toContain('Pat');
  expect(out.text).not.toContain(mobile.value);
  expect(unlock).toHaveBeenCalledTimes(status === 'locked' ? 1 : 0);
  if (status !== 'empty') await lockVault();
  const list = (await runPersonal('list_personal', {}, ctx)).text;
  expect(list).not.toContain(mobile.value);
  expect(list).not.toContain('Pat');
  const fields = JSON.parse(list).map(({ id }: { id: string }, i: number) => ({ ref: i + 1, field_id: id }));
  expect(fields).toHaveLength(2);
  if (status === 'unlocked') await unlockVault(pass);
  unlock.mockClear();
  const result = await runPersonal('fill_personal', { fields }, ctx);
  expect(result.text).toMatch(/screenshot/i);
  expect(result.text).toMatch(/field only/i);
  expect(result.text).toMatch(/network/i);
  expect(JSON.stringify(result)).not.toContain(mobile.value);
  expect(JSON.stringify(result)).not.toContain('Pat');
  expect(fillSaved).toHaveBeenCalledTimes(2);
  const events = vi.mocked(ctx.personal!.audit).mock.calls.map(([event]) => event);
  expect(events).toEqual([
    { action: 'ask_user_info', labels: ['Mobile', 'Name'] },
    ...fields.map(({ field_id }: {field_id: string}) => ({ action: 'fill_personal', field_id, site: 'https://example.test' })),
  ]);
  expect(JSON.stringify(events)).not.toContain(mobile.value);
  expect(JSON.stringify(events)).not.toContain('Pat');
  expect(personalTextSecrets.has(mobile.value)).toBe(true);
  expect(personalTextSecrets.has('Pat')).toBe(false);
  expect(unlock).toHaveBeenCalledTimes(status === 'locked' ? 1 : 0);
  await clearSessionValues();
  expect(JSON.parse((await runPersonal('list_personal', {}, ctx)).text)).toHaveLength(status === 'empty' ? 0 : 2);
});


it('forbids expired access, cancelled cards and unsupported requests without storing or filling', async () => {
  const { ctx, ask, fillSaved } = context();
  await expect(runPersonal('ask_user_info', { items: [{ ...items[0], type: 'password' }] }, ctx)).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
  ask.mockResolvedValueOnce(null);
  expect((await runPersonal('ask_user_info', { items }, ctx)).declined).toBe(true);
  expect((await runPersonal('list_personal', {}, ctx)).text).toBe('[]');
  ctx.personal!.current = () => false;
  await expect(runPersonal('fill_personal', { fields: [{ ref: 1, field_id: 'bogus' }] }, ctx)).rejects.toThrow();
  expect(fillSaved).not.toHaveBeenCalled();
});

it('returns the draft to the answer card after cancelling vault setup', async () => {
  const { ctx, unlock, ask } = context(true);
  unlock.mockResolvedValueOnce(false);
  ask.mockResolvedValueOnce({ save: true, answers: [{ value: mobile.value }, { value: 'Pat', aiVisible: true }] })
    .mockResolvedValueOnce(null);
  expect((await runPersonal('ask_user_info', { items }, ctx)).declined).toBe(true);
  expect(unlock).toHaveBeenCalledWith('setup');
  expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({
    defaultSave: true,
    initialAnswers: [{ value: mobile.value }, { value: 'Pat', aiVisible: true }],
  }));
  expect((await runPersonal('list_personal', {}, ctx)).text).toBe('[]');
  unlock.mockImplementationOnce(async () => { await setupVault(pass); return true; });
  await runPersonal('ask_user_info', { items }, ctx);
  expect(await getVaultStatus()).toBe('unlocked');
  expect(await loadPersonalFields()).toHaveLength(2);
  expect(JSON.stringify(local.data)).not.toContain(mobile.value);
});

it('keeps session fields isolated after a panel remount and stops when the session ends', async () => {
  await runPersonal('ask_user_info', { items }, context().ctx);
  const { ctx } = context();
  expect(JSON.parse((await runPersonal('list_personal', {}, ctx)).text)).toHaveLength(2);
  ctx.personal!.sessionId = 'another';
  expect((await runPersonal('list_personal', {}, ctx)).text).toBe('[]');
  await clearSessionValues();
  expect((await runPersonal('list_personal', {}, context().ctx)).text).toBe('[]');
});

it.each([true, false])('rebuilds masks after a panel reload without copying vault plaintext to session storage (save=%s)', async save => {
  const { restorePersonalMasks } = await import('../../src/lib/agent/personal-masks');
  const { ctx } = context(save);
  if (save) await setupVault(pass);
  const result = await runPersonal('ask_user_info', { items }, ctx);
  const field_id = JSON.parse(result.text).fields[0].field_id;
  await runPersonal('fill_personal', { fields: [{ ref: 1, field_id }] }, ctx);
  if (save) expect(JSON.stringify(session.data)).not.toContain(mobile.value);
  clearPersonalMasks();
  await restorePersonalMasks();
  expect(personalTextSecrets.has(mobile.value)).toBe(true);
  expect(personalTextSecrets.has('Pat')).toBe(false);
  await clearSessionValues();
  expect(JSON.stringify(session.data)).not.toContain(mobile.value);
  clearPersonalMasks();
  await restorePersonalMasks();
  expect(personalTextSecrets.has(mobile.value)).toBe(true);
  documents.set(7, {}); // a new document, even if the URL is unchanged
  await restorePersonalMasks();
  expect(personalTextSecrets.size).toBe(0);
});

it.each(['password', '주민등록번호', 'card number', '계좌번호', 'OTP', 'CAPTCHA', 'CVV2', 'Security code', 'IBAN', 'Number on card', 'Card digits', 'Credit card', '신용카드', '보안코드'])('refuses manual-only questions labeled %s even under a supported type', async label => {
  const { ctx, ask } = context();
  await expect(runPersonal('ask_user_info', { items: [{ label, type: 'text', why: 'Delivery' }] }, ctx)).rejects.toThrow(/manual/);
  expect(ask).not.toHaveBeenCalled();
});

it.each(['Company name', 'Postcard message', 'Discount code'])('still asks an ordinary question labeled %s', async label => {
  const { ctx, ask } = context();
  await runPersonal('ask_user_info', { items: [{ label, type: 'text', why: 'Delivery' }] }, ctx);
  expect(ask).toHaveBeenCalledTimes(1);
});

it('refuses a field whose form submits to another origin before asking or filling', async () => {
  const { ctx, confirmFill, fillSaved } = context();
  const asked = await runPersonal('ask_user_info', { items: [items[0]] }, ctx);
  const fields = [{ ref: 1, field_id: JSON.parse(asked.text).fields[0].field_id }];
  ctx.browser.refOriginInfo = (async () => ({
    ok: true, origin: 'https://example.test', documentId: 'doc', tag: 'input', inputType: 'text',
    formActionError: 'Refused: form action submits to another origin (https://evil.test).',
  })) as any;
  await expect(runPersonal('fill_personal', { fields }, ctx)).rejects.toThrow(/another origin/);
  expect(confirmFill).not.toHaveBeenCalled();
  expect(fillSaved).not.toHaveBeenCalled();
});

it('refuses off-site targets and never uses stale values after a refused unlock', async () => {
  const { ctx, fillSaved, unlock } = context(true);
  await setupVault(pass);
  const field = newPersonalField(mobile);
  await updatePersonalFields(() => [field]);
  const fields = [{ ref: 1, field_id: field.id }];
  await lockVault();
  const { makeSitePolicy } = await import('../../src/lib/agent/sites');
  ctx.sites = makeSitePolicy('other.test', '');
  await expect(runPersonal('fill_personal', { fields }, ctx)).rejects.toThrow(/allowed sites/);
  expect(unlock).not.toHaveBeenCalled();
  ctx.sites = undefined;
  unlock.mockResolvedValueOnce(false);
  expect((await runPersonal('fill_personal', { fields }, ctx)).declined).toBe(true);
  expect(fillSaved).not.toHaveBeenCalled();
});

it.each([false, true])('requires whole-batch approval and remembers only selected field/origin pairs (save=%s)', async save => {
  if (save) await setupVault(pass);
  const { ctx, confirmFill, fillSaved } = context(save);
  const browserTab = ctx.browser.tab;
  ctx.browser.tab = (async () => ({ url: 'about:blank' })) as any; // no site to grant while asking
  const asked = await runPersonal('ask_user_info', { items }, ctx);
  ctx.browser.tab = browserTab;
  const fields = JSON.parse(asked.text).fields
    .map(({ field_id }: { field_id: string }, i: number) => ({ ref: i + 1, field_id }));
  const fill = () => runPersonal('fill_personal', { fields }, ctx);
  confirmFill.mockResolvedValueOnce(null);
  expect(await fill()).toMatchObject({ declined: true, text: expect.stringMatching(/declined/i) });
  expect(fillSaved).not.toHaveBeenCalled();
  expect(confirmFill.mock.calls[0][0]).toEqual([
    { label: 'Mobile', group: '', site: 'https://example.test' },
    { label: 'Name', group: '', site: 'https://example.test' },
  ]);
  confirmFill.mockResolvedValueOnce([true, false]);
  await fill();
  expect(fillSaved).toHaveBeenCalledTimes(2);
  expect(fillSaved).toHaveBeenCalledWith(1, mobile.value, expect.objectContaining({ allowedOrigins: ['https://example.test'] }));
  confirmFill.mockResolvedValueOnce(null);
  expect((await fill()).declined).toBe(true);
  expect(confirmFill.mock.calls[2][0]).toEqual([{ label: 'Name', group: '', site: 'https://example.test' }]);
  expect(fillSaved).toHaveBeenCalledTimes(2);
  const one = () => runPersonal('fill_personal', { fields: fields.slice(0, 1) }, ctx);
  await one();
  expect(confirmFill).toHaveBeenCalledTimes(3);
  expect((await runPersonal('list_personal', {}, ctx)).text).not.toContain('example.test');
  ctx.browser.refOriginInfo = async () => ({ ok: true, origin: 'https://example.test:444', documentId: 'doc' });
  confirmFill.mockResolvedValueOnce(null);
  expect((await one()).declined).toBe(true);
  expect(fillSaved).toHaveBeenCalledTimes(3);
});

it('does not fill or grant a field edited while waiting for approval', async () => {
  await setupVault(pass);
  const { ctx, confirmFill, fillSaved } = context(true);
  const field = newPersonalField(mobile);
  await updatePersonalFields(() => [field]);
  confirmFill.mockImplementationOnce(async () => {
    await updatePersonalFields(() => [{ ...field, value: 'changed' }]);
    return [true];
  });
  await expect(runPersonal('fill_personal', { fields: [{ ref: 1, field_id: field.id }] }, ctx)).rejects.toThrow(/changed/);
  expect(fillSaved).not.toHaveBeenCalled();
  expect((await loadPersonalFields())![0].allowedOrigins).toBeUndefined();
});

it.each([
  ['phone', '010-1234-5678', ['01012345678', '010 1234 5678', '010.1234.5678', '+821012345678', '+82 10-1234-5678', '+82-10-1234-5678', '821012345678']],
  ['phone', '+82 10 1234 5678', ['01012345678', '010-1234-5678', '+82.10.1234.5678']],
  ['phone', '+82-2-123-5678', ['021235678', '02.123.5678', '02-123-5678']],
  ['email', 'Te.St+Label@Example.Org', ['te.st+label@example.org', 'TE.ST+LABEL@EXAMPLE.ORG', 'Te.sT+label@Example.org']],
] as const)('masks reformatted %s echoes of %s including form bodies', async (type, value, echoes) => {
  const { maskSecrets } = await import('../../src/lib/agent/steps');
  const { collectMaskSecrets } = await import('../../src/lib/vault/store');
  const { ctx, ask } = context(false);
  ask.mockResolvedValueOnce({ save: false, answers: [{ value }] });
  const result = await runPersonal('ask_user_info', { items: [{ label: 'Contact', why: 'Delivery', type }] }, ctx);
  const field_id = JSON.parse(result.text).fields[0].field_id;
  await runPersonal('fill_personal', { fields: [{ ref: 1, field_id }] }, ctx);
  const secrets = collectMaskSecrets({});
  for (const echo of echoes) {
    expect(maskSecrets('prefix ' + echo, secrets)).toBe('prefix ••••');
    expect(maskSecrets(encodeURIComponent(echo), secrets)).toBe('••••');
  }
  expect(maskSecrets('010 1234 8888', secrets)).toBe('010 1234 8888');
  expect(collectMaskSecrets({}, 'screenshot')).toEqual([]);
});

it('keeps masks for the whole session across navigation and new documents, and drops them when the session ends', async () => {
  const { restorePersonalMasks } = await import('../../src/lib/agent/personal-masks');
  const { endPersonalSessionMasks } = await import('../../src/lib/agent/personal-masks');
  const { releasePersonalSessionMasks } = await import('../../src/lib/vault/personal');
  const { maskSecrets } = await import('../../src/lib/agent/steps');
  const { collectMaskSecrets } = await import('../../src/lib/vault/store');
  const { ctx } = context(false);
  const answer = await runPersonal('ask_user_info', { items }, ctx);
  const field_id = JSON.parse(answer.text).fields[0].field_id;
  const fill = () => runPersonal('fill_personal', { fields: [{ ref: 1, field_id }] }, ctx);
  await fill();
  documents.set(8, {});
  ctx.browser.tabId = 8;
  await fill();
  // Submit: both tabs load new documents, the registries inside the pages are gone.
  documents.set(7, {});
  documents.set(8, {});
  await restorePersonalMasks();
  expect(personalTextSecrets.has(mobile.value)).toBe(true);
  expect(maskSecrets('Confirmed ' + mobile.value + ' body=' + encodeURIComponent(mobile.value), collectMaskSecrets({}))).toBe('Confirmed •••• body=••••');
  // Tabs closing and a vault-less restore do not drop it either.
  documents.clear();
  await restorePersonalMasks();
  expect(personalTextSecrets.has(mobile.value)).toBe(true);
  expect(personalTextSecrets.has('Pat')).toBe(false);
  // Another session ending leaves it alone; its own ending releases it.
  releasePersonalSessionMasks('someone-else');
  expect(personalTextSecrets.has(mobile.value)).toBe(true);
  await endPersonalSessionMasks('test');
  documents.set(7, {});
  await restorePersonalMasks();
  expect(personalTextSecrets.size).toBe(0);
});

describe('session masks survive a panel reopen', () => {
  const RECORD = 'personalSessionMaskRefs';
  async function filled(save: boolean) {
    if (save) await setupVault(pass);
    const { ctx } = context(save);
    const out = await runPersonal('ask_user_info', { items }, ctx);
    const field_id = JSON.parse(out.text).fields[0].field_id;
    await runPersonal('fill_personal', { fields: [{ ref: 1, field_id }] }, ctx);
    return { field_id };
  }
  const reopen = async () => {
    const { restorePersonalMasks } = await import('../../src/lib/agent/personal-masks');
    clearPersonalMasks(); // the panel's memory is gone
    documents.set(7, {}); // the confirmation page is a new document, never filled
    await restorePersonalMasks();
  };

  it.each([false, true])('restores the mask for a new document with the vault unlocked (save=%s)', async save => {
    await filled(save);
    await reopen();
    expect(personalTextSecrets.has(mobile.value)).toBe(true);
    expect(personalTextSecrets.has('Pat')).toBe(false);
  });

  it('withholds reads until unlock when a referenced vault field cannot be read', async () => {
    const { missingPersonalIds } = await import('../../src/lib/vault/personal');
    const { restorePersonalMasks } = await import('../../src/lib/agent/personal-masks');
    await filled(true);
    await lockVault();
    await reopen();
    expect(missingPersonalIds.size).toBeGreaterThan(0);
    expect(personalTextSecrets.has(mobile.value)).toBe(false);
    await unlockVault(pass);
    await restorePersonalMasks();
    expect(missingPersonalIds.size).toBe(0);
    expect(personalTextSecrets.has(mobile.value)).toBe(true);
  });

  it('stores references only and removes the record when the session ends or releases', async () => {
    const { endPersonalSessionMasks, restorePersonalMasks } = await import('../../src/lib/agent/personal-masks');
    await filled(true);
    await filled(false);
    const stored = JSON.stringify(session.data[RECORD]);
    expect(stored).toContain('"test"');
    expect(stored).not.toContain(mobile.value);
    expect(stored).not.toContain('Pat');
    expect(stored).not.toMatch(/1234|example/);
    expect(JSON.stringify(local.data)).not.toContain(mobile.value);
    await clearSessionValues();
    expect(session.data[RECORD]).toBeUndefined();
    await reopen();
    expect(personalTextSecrets.size).toBe(0);
    await filled(false);
    await endPersonalSessionMasks('test');
    expect(session.data[RECORD]).toBeUndefined();
    documents.set(7, {});
    await restorePersonalMasks();
    expect(personalTextSecrets.size).toBe(0);
  });
});

it('tells the model exactly what is masked and for how long', async () => {
  const { ctx } = context(false);
  const field_id = JSON.parse((await runPersonal('ask_user_info', { items }, ctx)).text).fields[0].field_id;
  const name_id = JSON.parse((await runPersonal('ask_user_info', { items: [items[1]] }, ctx)).text).fields[0].field_id;
  const text = (await runPersonal('fill_personal', { fields: [{ ref: 1, field_id }, { ref: 2, field_id: name_id }] }, ctx)).text;
  expect(text).toMatch(/\[1\] Mobile: masked in snapshots, page text, network bodies and console output on every page and tab until this AI session ends or the side panel closes/);
  expect(text).toMatch(/\[2\] Name: masked in the filled field only, and only while this page stays loaded/);
  expect(text).toMatch(/Screenshots are not masked/);
});

it('shows the current site on the ask card and grants only that origin to the answered fields, saved or session-only', async () => {
  await setupVault(pass);
  for (const save of [false, true]) {
    const { ctx, ask, confirmFill, fillSaved } = context(save);
    const out = await runPersonal('ask_user_info', { items }, ctx);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ site: 'https://example.test' }));
    const fields = JSON.parse(out.text).fields.map(({ field_id }: { field_id: string }, i: number) => ({ ref: i + 1, field_id }));
    await runPersonal('fill_personal', { fields }, ctx);
    expect(confirmFill).not.toHaveBeenCalled();
    expect(fillSaved).toHaveBeenCalledTimes(2);
    if (save) expect((await loadPersonalFields())!.map(f => f.allowedOrigins)).toEqual([['https://example.test'], ['https://example.test']]);
    ctx.browser.refOriginInfo = async () => ({ ok: true, origin: 'https://other.test', documentId: 'doc', inputType: 'text' }) as any;
    confirmFill.mockResolvedValueOnce(null);
    expect((await runPersonal('fill_personal', { fields }, ctx)).declined).toBe(true);
    expect(confirmFill.mock.calls[0][0].map(r => r.site)).toEqual(['https://other.test', 'https://other.test']);
    await clearSessionValues();
  }
});

it.each([
  ['a non-web page', 'chrome://newtab/', undefined],
  ['an insecure http page', 'http://example.test/', undefined],
  ['no tab at all', undefined, undefined],
  ['a page outside the site limit', 'https://example.test/', 'other.test'],
])('shows no site and grants nothing on %s', async (_name, url, limit) => {
  const { ctx, ask, confirmFill } = context(false);
  ctx.browser.tab = (async () => { if (!url) throw new Error('no tab'); return { url }; }) as any;
  if (limit) ctx.sites = (await import('../../src/lib/agent/sites')).makeSitePolicy(limit, '');
  const out = await runPersonal('ask_user_info', { items }, ctx);
  expect(ask.mock.calls[0][0].site).toBeUndefined();
  ctx.browser.tab = (async () => ({ url: 'https://example.test' })) as any;
  ctx.sites = undefined;
  const fields = JSON.parse(out.text).fields.map(({ field_id }: { field_id: string }, i: number) => ({ ref: i + 1, field_id }));
  confirmFill.mockResolvedValueOnce([false, false]);
  await runPersonal('fill_personal', { fields }, ctx);
  expect(confirmFill).toHaveBeenCalledTimes(1);
});

it('keeps allowed sites on a label edit, resets them when the value changes, and switches one site back to ask', async () => {
  const { editedPersonalField, withoutAllowedOrigin } = await import('../../src/lib/vault/personal');
  const field = { ...newPersonalField(mobile), allowedOrigins: ['https://a.test', 'https://b.test'] };
  expect(editedPersonalField(field, { ...field, label: 'Phone' }).allowedOrigins).toEqual(['https://a.test', 'https://b.test']);
  expect(editedPersonalField(field, { ...field, value: '+82-1234-0000' }).allowedOrigins).toBeUndefined();
  expect(editedPersonalField(undefined, field).allowedOrigins).toBeUndefined();
  const one = withoutAllowedOrigin(field, 'https://a.test');
  expect(one.allowedOrigins).toEqual(['https://b.test']);
  expect(field.allowedOrigins).toHaveLength(2);
  expect('allowedOrigins' in withoutAllowedOrigin(one, 'https://b.test')).toBe(false);

  await setupVault(pass);
  await updatePersonalFields(() => [field]);
  await updatePersonalFields(c => c.map(f => withoutAllowedOrigin(f, 'https://a.test')));
  expect((await loadPersonalFields())![0].allowedOrigins).toEqual(['https://b.test']);
  await lockVault();
  await expect(updatePersonalFields(c => c.map(f => withoutAllowedOrigin(f, 'https://b.test')))).rejects.toThrow(/locked/);
});

it('allows session-only ask_user_info and fill_personal while the vault stays locked, merging cached vault metadata in list_personal', async () => {
  await setupVault(pass);
  const savedField = newPersonalField({ label: 'Home Email', type: 'email', group: 'Personal', value: 'saved@example.test' });
  await updatePersonalFields(() => [savedField]);
  await lockVault();

  const { ctx, unlock, fillSaved } = context(false);
  const askOut = await runPersonal('ask_user_info', { items }, ctx);
  expect(unlock).not.toHaveBeenCalled();

  const listed = JSON.parse((await runPersonal('list_personal', {}, ctx)).text) as Array<Record<string, unknown>>;
  expect(listed.map(f => f.label)).toEqual(['Home Email', 'Mobile', 'Name']);
  for (const entry of listed) expect('value' in entry).toBe(false);
  expect(JSON.stringify(listed)).not.toContain('saved@example.test');
  expect(JSON.stringify(listed)).not.toContain(mobile.value);

  const sessionFieldId = JSON.parse(askOut.text).fields[0].field_id as string;
  await runPersonal('fill_personal', { fields: [{ ref: 1, field_id: sessionFieldId }] }, ctx);
  expect(unlock).not.toHaveBeenCalled();
  expect(fillSaved).toHaveBeenCalledTimes(1);
});
