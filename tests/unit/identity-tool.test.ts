// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityConfirm } from '../../src/lib/identity/fill';
import type { IdentityFillPlan, IdentityProbe } from '../../src/lib/identity/injected';
import { consentHash, identityHints, type IdentityProfile } from '../../src/lib/identity/profile';

const localMem = new Map<string, unknown>();
const sessionMem = new Map<string, unknown>();
const area = (mem: Map<string, unknown>) => ({
  get: vi.fn(async (k: string) => (mem.has(k) ? { [k]: mem.get(k) } : {})),
  set: vi.fn(async (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) mem.set(k, structuredClone(v));
  }),
  remove: vi.fn(async (k: string) => mem.delete(k)),
});
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => ({ id, url: URL_, windowId: 3 }),
    update: vi.fn(async () => ({})),
  },
  windows: { update: vi.fn(async () => ({})) },
  scripting: { executeScript: async () => [{ result: undefined }] },
  storage: { local: area(localMem), session: area(sessionMem) },
});

const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
const { identityHintForUrl } = await import('../../src/lib/identity/hints');
const { grantAutoFill, saveIdentityProfile } = await import('../../src/lib/identity/store');
const { lockVault, sessionActiveSecrets, setupVault, unlockVault } = await import('../../src/lib/vault/store');
const { loadIdentityHints } = await import('../../src/lib/identity/store');
const { isRiskyLabel } = await import('../../src/lib/agent/risky');
const { stepToCode } = await import('../../src/lib/agent/steps');

const SITE = 'https://easysign.anyid.go.kr';
const URL_ = `${SITE}/esign/`;
const REQUIRED = ['개인정보 수집ㆍ이용 동의', '개인정보 제3자 제공 동의', '서비스이용약관 동의'];
const PROFILE: IdentityProfile = {
  id: 'p1',
  label: '내 정보',
  name: '홍길동',
  birthDate: '19900101',
  phone: '01012345678',
  simpleAuthProviders: ['naver'],
  autoFill: [],
};

function fakeBrowser() {
  const plans: IdentityFillPlan[] = [];
  const probe: IdentityProbe = {
    matched: true,
    origin: SITE,
    providers: [{ label: '네이버', selected: false }],
    consents: REQUIRED.map((label) => ({ label, required: true, checked: false })),
    unknownConsents: 0,
    hasSubmit: true,
    blockers: [],
  };
  const b = {
    tabId: 7,
    lastTarget: undefined,
    tab: async () => ({ id: 7, url: URL_ }),
    // What a page would echo back after the fill: the model must not get to read it.
    snapshotText: async () => `<page_snapshot>\nURL: ${URL_}\n홍길동님 010-1234-5678 로 인증 요청을 보냈습니다 (19900101)\n</page_snapshot>`,
    screenshot: async () => '',
    settle: async () => {},
    navTarget: async () => '',
    describe: async () => undefined,
    submitLabel: async () => '',
    identityProbe: vi.fn(async () => probe),
    identityFill: vi.fn(async (_a: unknown, plan: IdentityFillPlan) => {
      plans.push(plan);
      return { ok: true, origin: SITE, filled: 4, provider: '네이버', consented: plan.consents ?? [], submitted: plan.submit };
    }),
  };
  return { b, plans };
}

const ctxFor = (b: unknown, extra: Record<string, unknown> = {}) => ({ browser: b, folders: [], vision: false, identity: identityHints([PROFILE]), ...extra }) as never;
const once: IdentityConfirm = async () => ({ choice: 'once', profileId: 'p1' });

beforeEach(async () => {
  localMem.clear();
  sessionMem.clear();
  sessionActiveSecrets.clear();
  await setupVault('correct horse battery');
  await saveIdentityProfile(PROFILE);
});

describe('fill_identity tool', () => {
  it('is offered only when a profile exists, and takes no values', () => {
    const base = { folders: [], vision: false };
    const withProfile = getToolDefs({ ...base, identity: identityHints([PROFILE]) }).find((d) => d.name === 'fill_identity');

    expect(getToolDefs({ ...base, identity: [] }).some((d) => d.name === 'fill_identity')).toBe(false);
    expect(getToolDefs(base).some((d) => d.name === 'fill_identity')).toBe(false);
    expect(Object.keys((withProfile!.parameters as { properties: object }).properties)).toEqual(['profile']);
  });

  it('is not offered to a look-only run and refuses if called there', async () => {
    const { b } = fakeBrowser();

    const out = await executeTool('fill_identity', {}, ctxFor(b, { readOnly: true, confirmIdentity: once }));

    expect(getToolDefs({ folders: [], vision: false, readOnly: true, identity: identityHints([PROFILE]) }).some((d) => d.name === 'fill_identity')).toBe(false);
    expect(out.error).toBe(true);
    expect(b.identityFill).not.toHaveBeenCalled();
  });

  it('fills after the user allows it and tells the model nothing about the values', async () => {
    const { b, plans } = fakeBrowser();

    const out = await executeTool('fill_identity', {}, ctxFor(b, { confirmIdentity: once }));

    expect(out.error).toBeFalsy();
    expect(plans[0].values.name).toBe('홍길동');
    expect(out.text).toContain('Filled identity profile "내 정보"');
    for (const v of ['홍길동', '010-1234-5678', '01012345678', '19900101']) expect(out.text).not.toContain(v);
    expect(out.text).toContain('••••');
    expect(out.step).toEqual({ action: 'identity', value: '내 정보' });
  });

  it('keeps masking the values in later tool results of the session', async () => {
    const { b } = fakeBrowser();
    await executeTool('fill_identity', {}, ctxFor(b, { confirmIdentity: once }));

    const later = await executeTool('get_page', {}, ctxFor(b));

    expect(later.text).not.toContain('홍길동');
    expect(later.text).not.toContain('010-1234-5678');
  });

  it('ends the run when the user declines', async () => {
    const { b } = fakeBrowser();

    const out = await executeTool('fill_identity', {}, ctxFor(b, { confirmIdentity: async () => ({ choice: 'deny' }) }));

    expect(out).toMatchObject({ error: true, declined: true });
    expect(b.identityFill).not.toHaveBeenCalled();
  });

  it('fills nothing unattended unless the site is pre-approved', async () => {
    const { b, plans } = fakeBrowser();

    const refused = await executeTool('fill_identity', {}, ctxFor(b));
    await grantAutoFill('p1', SITE, consentHash(REQUIRED));
    const allowed = await executeTool('fill_identity', {}, ctxFor(b));

    expect(refused.error).toBe(true);
    expect(refused.text).toMatch(/not pre-approved/);
    expect(allowed.error).toBeFalsy();
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ consents: REQUIRED, submit: true });
  });

  it('stops a pre-approved fill once the vault is locked', async () => {
    const { b } = fakeBrowser();
    await grantAutoFill('p1', SITE, consentHash(REQUIRED));
    await lockVault();

    const out = await executeTool('fill_identity', {}, ctxFor(b));

    expect(out.error).toBe(true);
    expect(out.text).toMatch(/locked/);
    expect(b.identityFill).not.toHaveBeenCalled();
  });

  it('asks the user for the vault password when the vault is locked, then fills', async () => {
    const { b, plans } = fakeBrowser();
    await lockVault();
    const unlockAsked = vi.fn(async () => {
      await unlockVault('correct horse battery');
      return true;
    });

    const out = await executeTool('fill_identity', {}, ctxFor(b, { confirmIdentity: once, unlockVault: unlockAsked }));

    expect(unlockAsked).toHaveBeenCalledTimes(1);
    expect(out.error).toBeFalsy();
    expect(plans).toHaveLength(1);
  });

  it('never asks for the password in an unattended run', async () => {
    const { b } = fakeBrowser();
    await lockVault();
    const unlockAsked = vi.fn(async () => true);

    const out = await executeTool('fill_identity', {}, ctxFor(b, { unattended: true, unlockVault: unlockAsked }));

    expect(unlockAsked).not.toHaveBeenCalled();
    expect(out.error).toBe(true);
  });
});

describe('a verification window behind the others', () => {
  it('is brought to the front once filled, so the user sees it at once', async () => {
    const { b } = fakeBrowser();
    vi.mocked(chrome.windows.update).mockClear();

    const out = await executeTool('fill_identity', {}, ctxFor(b, { confirmIdentity: once }));

    expect(out.error).toBeFalsy();
    expect(chrome.tabs.update).toHaveBeenCalledWith(7, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledWith(3, { focused: true });
  });

  it('is left where it is when nothing was filled', async () => {
    const { b } = fakeBrowser();
    vi.mocked(chrome.windows.update).mockClear();

    await executeTool('fill_identity', {}, ctxFor(b, { confirmIdentity: async () => ({ choice: 'deny' }) }));

    expect(chrome.windows.update).not.toHaveBeenCalled();
  });
});

describe('a locked vault', () => {
  it('still offers fill_identity, with no label, and says the user will be asked for the password', async () => {
    await lockVault();

    const hints = await loadIdentityHints();
    const line = identityHintForUrl(hints, URL_);

    expect(hints).toEqual([{ label: '', locked: true }]);
    expect(getToolDefs({ folders: [], vision: false, identity: hints }).some((d) => d.name === 'fill_identity')).toBe(true);
    expect(line).toContain('fill_identity');
    expect(line).toMatch(/locked/);
    expect(line).not.toContain('""');
  });

  it('gives the labels once it is open, and nothing when there is no vault', async () => {
    expect(await loadIdentityHints()).toEqual([{ label: '내 정보' }]);
    localMem.clear();
    sessionMem.clear();
    expect(await loadIdentityHints()).toEqual([]);
  });
});

describe('around the tool', () => {
  it('hints the profile label on the identity form and nowhere else', () => {
    const hints = identityHints([PROFILE]);

    const here = identityHintForUrl(hints, URL_);

    expect(here).toContain('"내 정보"');
    expect(here).toContain('fill_identity');
    expect(here).not.toContain('홍길동');
    expect(identityHintForUrl(hints, 'https://www.gov.kr/')).toBe('');
    expect(identityHintForUrl(hints, 'https://easysign.anyid.go.kr.evil.example/')).toBe('');
  });

  it('treats the request button as a click the user confirms', () => {
    expect(isRiskyLabel('인증 요청')).toBe(true);
    expect(isRiskyLabel('인증요청')).toBe(true);
    expect(isRiskyLabel('본인인증')).toBe(true);
    expect(isRiskyLabel('닫기')).toBe(false);
  });

  it('exports the step as a comment without any value', () => {
    const code = stepToCode({ action: 'identity', value: '내 정보' });

    expect(code.startsWith('//')).toBe(true);
    expect(code).toContain('내 정보');
  });

  it('refuses a plain click on the request button of an identity form, so only fill_identity can send it', async () => {
    const { b } = fakeBrowser();
    const click = vi.fn(async () => 'clicked');
    const withButton = { ...b, click, describe: async () => ({ name: '인증 요청', role: 'button' }) };

    const out = await executeTool('click', { ref: 1 }, ctxFor(withButton));

    expect(click).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).toContain('fill_identity');
  });
});
