import { describe, expect, it, vi } from 'vitest';
import { EASYSIGN_ADAPTER } from '../../src/lib/identity/adapters';
import { runIdentityFill, SubmitLimiter, SUBMIT_MIN_INTERVAL_MS, SUBMIT_WINDOW_MS, type IdentityBrowser, type IdentityConfirm, type IdentityDeps } from '../../src/lib/identity/fill';
import type { IdentityFillPlan, IdentityFillResult, IdentityProbe } from '../../src/lib/identity/injected';
import { consentHash, type IdentityProfile } from '../../src/lib/identity/profile';

vi.stubGlobal('chrome', { storage: { local: {}, session: {} } });

const SITE = 'https://easysign.anyid.go.kr';
const REQUIRED = ['개인정보 수집ㆍ이용 동의', '개인정보 제3자 제공 동의', '서비스이용약관 동의'];
const HASH = consentHash(REQUIRED);

function profile(over: Partial<IdentityProfile> = {}): IdentityProfile {
  return { id: 'p1', label: '내 정보', name: '홍길동', birthDate: '19900101', phone: '01012345678', simpleAuthProviders: ['naver'], autoFill: [], ...over };
}

function probe(over: Partial<IdentityProbe> = {}): IdentityProbe {
  return {
    matched: true,
    origin: SITE,
    providers: [{ label: '네이버', selected: false }],
    consents: REQUIRED.map((label) => ({ label, required: true, checked: false })),
    unknownConsents: 0,
    hasSubmit: true,
    blockers: [],
    ...over,
  };
}

function setup(opts: { profiles?: IdentityProfile[] | null; probe?: IdentityProbe | undefined; fill?: Partial<IdentityFillResult>; now?: number } = {}) {
  const plans: IdentityFillPlan[] = [];
  const browser: IdentityBrowser = {
    identityProbe: vi.fn(async () => ('probe' in opts ? opts.probe : probe())),
    identityFill: vi.fn(async (_a, plan) => {
      plans.push(plan);
      return { ok: true, origin: SITE, filled: 4, provider: '네이버', consented: plan.consents ?? [], submitted: plan.submit, ...opts.fill };
    }),
  };
  const secrets: string[] = [];
  const grants: [string, string, string][] = [];
  const clock = { now: opts.now ?? 1_000_000 };
  const deps: IdentityDeps = {
    adapters: [EASYSIGN_ADAPTER],
    loadProfiles: vi.fn(async () => ('profiles' in opts ? opts.profiles! : [profile()])),
    grant: vi.fn(async (id, origin, hash) => void grants.push([id, origin, hash])),
    registerSecrets: (v) => void secrets.push(...v),
    limiter: new SubmitLimiter(),
    now: () => clock.now,
  };
  return { browser, deps, plans, secrets, grants, clock };
}

const answer = (d: Awaited<ReturnType<IdentityConfirm>>): IdentityConfirm => vi.fn(async () => d);
const granted = (over: Partial<IdentityProfile> = {}) => profile({ autoFill: [{ origin: SITE, consentHash: HASH }], ...over });

describe('finding the form and the profile', () => {
  it('reports when no supported form is on the page', async () => {
    const s = setup({ probe: undefined });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(out.ok).toBe(false);
    expect(s.deps.loadProfiles).not.toHaveBeenCalled();
  });

  it('asks for an unlock when the vault is locked, pre-approved or not', async () => {
    const s = setup({ profiles: null });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(out).toMatchObject({ ok: false, locked: true });
    expect(s.browser.identityFill).not.toHaveBeenCalled();
  });

  it('asks the user for the vault password when the vault is locked, then goes on with the fill', async () => {
    const s = setup();
    vi.mocked(s.deps.loadProfiles).mockResolvedValueOnce(null);
    const unlock = vi.fn(async () => true);
    const confirm = answer({ choice: 'once', profileId: 'p1' });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm, unlock }, s.deps);

    expect(unlock).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ ok: true, profileLabel: '내 정보' });
    expect(s.browser.identityFill).toHaveBeenCalledTimes(1);
  });

  it('fills nothing when the user closes the password card without unlocking', async () => {
    const s = setup({ profiles: null });
    const unlock = vi.fn(async () => false);

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'once', profileId: 'p1' }), unlock }, s.deps);

    expect(unlock).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ ok: false, locked: true });
    expect(s.browser.identityFill).not.toHaveBeenCalled();
  });

  it('gives the same answer with no profile stored and for an unknown label', async () => {
    const elsewhere = setup({ profiles: [] });
    const wrongLabel = setup();

    const a = await runIdentityFill({ browser: elsewhere.browser, mode: 'agent', confirm: answer({ choice: 'deny' }) }, elsewhere.deps);
    const b = await runIdentityFill({ browser: wrongLabel.browser, mode: 'agent', profileLabel: '엄마', confirm: answer({ choice: 'deny' }) }, wrongLabel.deps);

    expect(a.message).toBe(b.message);
    expect(a.ok || b.ok).toBe(false);
  });
});

describe('asking the user', () => {
  it('shows hints, not values, and fills only the fields on "once"', async () => {
    const s = setup();
    const confirm = answer({ choice: 'once', profileId: 'p1' });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm }, s.deps);

    const req = vi.mocked(confirm).mock.calls[0][0];
    expect(JSON.stringify(req)).not.toContain('홍길동');
    expect(JSON.stringify(req)).not.toContain('01012345678');
    expect(req.profiles[0]).toMatchObject({ label: '내 정보', name: '홍*동', phone: '010-****-5678' });
    expect(req.consents).toEqual(REQUIRED);
    expect(out.ok).toBe(true);
    expect(s.plans[0].consents).toBeUndefined();
    expect(s.plans[0].submit).toBe(false);
    expect(s.grants).toEqual([]);
  });

  it('stops the run and fills nothing on "deny"', async () => {
    const s = setup();

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'deny' }) }, s.deps);

    expect(out).toMatchObject({ ok: false, declined: true });
    expect(s.browser.identityFill).not.toHaveBeenCalled();
    expect(s.secrets).toEqual([]);
  });

  it('saves the pre-approval with the consents shown and does everything on "always"', async () => {
    const s = setup();

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'always', profileId: 'p1' }) }, s.deps);

    expect(s.grants).toEqual([['p1', SITE, HASH]]);
    expect(s.plans[0].consents).toEqual(REQUIRED);
    expect(s.plans[0].submit).toBe(true);
    expect(out.submitted).toBe(true);
  });

  it('uses the profile picked on the card over the one the model named', async () => {
    const s = setup({ profiles: [profile(), profile({ id: 'p2', label: '회사폰', phone: '01099998888' })] });
    const confirm = answer({ choice: 'once', profileId: 'p2' });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', profileLabel: '내 정보', confirm }, s.deps);

    expect(vi.mocked(confirm).mock.calls[0][0].suggestedId).toBe('p1');
    expect(out.profileLabel).toBe('회사폰');
    expect(s.plans[0].values.phone).toBe('01099998888');
  });

  it('refuses a profile id that is not allowed on this site', async () => {
    const s = setup();

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'once', profileId: 'nope' }) }, s.deps);

    expect(out.ok).toBe(false);
    expect(s.browser.identityFill).not.toHaveBeenCalled();
  });
});

describe('pre-approved sites', () => {
  it('fills, ticks the required consents and requests without asking', async () => {
    const s = setup({ profiles: [granted()] });
    const confirm = answer({ choice: 'deny' });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm }, s.deps);

    expect(confirm).not.toHaveBeenCalled();
    expect(s.plans[0]).toMatchObject({ consents: REQUIRED, submit: true });
    expect(out.message).toMatch(/approve on their phone/);
  });

  it('works unattended, and refuses unattended when not pre-approved', async () => {
    const ok = setup({ profiles: [granted()] });
    const no = setup();

    expect((await runIdentityFill({ browser: ok.browser, mode: 'agent' }, ok.deps)).ok).toBe(true);
    const refused = await runIdentityFill({ browser: no.browser, mode: 'agent' }, no.deps);

    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/not pre-approved/);
    expect(no.browser.identityFill).not.toHaveBeenCalled();
  });

  it('asks again when the consents changed since approval', async () => {
    const changed = probe({ consents: [...REQUIRED, '고유식별정보처리동의'].map((label) => ({ label, required: true, checked: false })) });
    const s = setup({ profiles: [granted()], probe: changed });
    const confirm = answer({ choice: 'once', profileId: 'p1' });

    await runIdentityFill({ browser: s.browser, mode: 'agent', confirm }, s.deps);

    expect(confirm).toHaveBeenCalledOnce();
    expect(s.plans[0].consents).toBeUndefined();
  });

  it('asks again, and ticks nothing even on "always", when the page shows a consent the adapter does not know', async () => {
    const s = setup({ profiles: [granted()], probe: probe({ unknownConsents: 1 }) });
    const confirm = answer({ choice: 'always', profileId: 'p1' });

    await runIdentityFill({ browser: s.browser, mode: 'agent', confirm }, s.deps);

    expect(vi.mocked(confirm).mock.calls[0][0].canAutoConsent).toBe(false);
    expect(s.plans[0].consents).toBeUndefined();
    expect(s.plans[0].submit).toBe(false);
  });

  it('stores no pre-approval on "always" while the page shows a consent the adapter does not know', async () => {
    const s = setup({ probe: probe({ unknownConsents: 1 }) });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'always', profileId: 'p1' }) }, s.deps);

    expect(out.ok).toBe(true);
    expect(s.grants).toEqual([]);
  });

  it('reports the vault as locked, and fills nothing, when the pre-approval cannot be saved', async () => {
    const s = setup();
    vi.mocked(s.deps.grant).mockRejectedValueOnce(new Error('Vault is locked.'));

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'always', profileId: 'p1' }) }, s.deps);

    expect(out).toMatchObject({ ok: false, locked: true });
    expect(s.browser.identityFill).not.toHaveBeenCalled();
  });

  it('never automates consents or the request for a form inside another page, pre-approved or not', async () => {
    const s = setup({ profiles: [granted()], probe: probe({ frameId: 3, embeddedIn: 'https://portal.example' }) });
    const confirm = answer({ choice: 'always', profileId: 'p1' });

    await runIdentityFill({ browser: s.browser, mode: 'agent', confirm }, s.deps);

    expect(vi.mocked(confirm).mock.calls[0][0]).toMatchObject({ canAutoConsent: false, embeddedIn: 'https://portal.example' });
    expect(s.plans[0]).toMatchObject({ consents: undefined, submit: false });
    expect(s.grants).toEqual([]);
  });

  it('fills nothing when the vault was locked while the approval card was open', async () => {
    const s = setup();
    vi.mocked(s.deps.loadProfiles).mockResolvedValueOnce([profile()]).mockResolvedValueOnce(null);

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent', confirm: answer({ choice: 'once', profileId: 'p1' }) }, s.deps);

    expect(out).toMatchObject({ ok: false, locked: true });
    expect(s.browser.identityFill).not.toHaveBeenCalled();
  });

  it('offers the default profile first when the model names none', async () => {
    const s = setup({ profiles: [profile(), profile({ id: 'p2', label: '회사폰', isDefault: true })] });
    const confirm = answer({ choice: 'deny' });

    await runIdentityFill({ browser: s.browser, mode: 'agent', confirm }, s.deps);

    expect(vi.mocked(confirm).mock.calls[0][0].suggestedId).toBe('p2');
  });

  it('fills the default profile from the fill button when several fit and none was picked', async () => {
    const s = setup({ profiles: [profile(), profile({ id: 'p2', label: '회사폰', phone: '01099998888', isDefault: true })] });

    const out = await runIdentityFill({ browser: s.browser, mode: 'manual' }, s.deps);

    expect(out).toMatchObject({ ok: true, profileLabel: '회사폰' });
  });

  it('fills only the frame the form was found in', async () => {
    const s = setup({ profiles: [granted()], probe: probe({ frameId: 7 }) });

    await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(vi.mocked(s.browser.identityFill).mock.calls[0][2]).toBe(7);
  });

  it('asks when the model names a profile other than the pre-approved one', async () => {
    const s = setup({ profiles: [granted(), profile({ id: 'p2', label: '회사폰' })] });
    const confirm = answer({ choice: 'once', profileId: 'p2' });

    await runIdentityFill({ browser: s.browser, mode: 'agent', profileLabel: '회사폰', confirm }, s.deps);

    expect(vi.mocked(confirm).mock.calls[0][0]).toMatchObject({ suggestedId: 'p2', grantedId: 'p1' });
  });

  it('fills but does not request while the user still has a field to enter', async () => {
    const s = setup({ profiles: [granted()], probe: probe({ blockers: ['주민등록번호'] }) });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(s.plans[0].submit).toBe(false);
    expect(out.message).toMatch(/주민등록번호/);
  });
});

describe('request rate limit', () => {
  it('sends one request a minute per site', async () => {
    const s = setup({ profiles: [granted()] });

    await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);
    s.clock.now += SUBMIT_MIN_INTERVAL_MS - 1;
    const second = await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);
    s.clock.now += 2;
    await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(s.plans.map((p) => p.submit)).toEqual([true, false, true]);
    expect(second.ok).toBe(true);
    expect(second.message).toMatch(/not pressed/);
  });

  it('sends at most three in ten minutes, then again once the window has passed', () => {
    const limiter = new SubmitLimiter();
    let now = 0;
    for (let i = 0; i < 3; i++) {
      expect(limiter.allowed(SITE, now)).toBe(true);
      limiter.record(SITE, now);
      now += SUBMIT_MIN_INTERVAL_MS;
    }

    expect(limiter.allowed(SITE, now)).toBe(false);
    expect(limiter.allowed('https://other.example', now)).toBe(true);
    expect(limiter.allowed(SITE, SUBMIT_WINDOW_MS + 1)).toBe(true);
  });

  it('does not count a request the page did not send', async () => {
    const s = setup({ profiles: [granted()], fill: { submitted: false, notSubmitted: 'The request button is not available.' } });

    await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(s.deps.limiter.allowed(SITE, s.clock.now + 1)).toBe(true);
  });
});

describe('the user fills by hand (no AI)', () => {
  it('fills the fields only, even on a pre-approved site', async () => {
    const s = setup({ profiles: [granted()] });

    const out = await runIdentityFill({ browser: s.browser, mode: 'manual', profileId: 'p1' }, s.deps);

    expect(out.ok).toBe(true);
    expect(s.plans[0].consents).toBeUndefined();
    expect(s.plans[0].submit).toBe(false);
  });

  it('needs a choice when several profiles fit', async () => {
    const s = setup({ profiles: [profile(), profile({ id: 'p2', label: '회사폰' })] });

    const out = await runIdentityFill({ browser: s.browser, mode: 'manual' }, s.deps);

    expect(out.ok).toBe(false);
    expect(s.browser.identityFill).not.toHaveBeenCalled();
  });
});

describe('what leaves this module', () => {
  it('registers the values for masking before the page is written to', async () => {
    const s = setup({ profiles: [granted()] });
    let registeredFirst = false;
    vi.mocked(s.browser.identityFill).mockImplementationOnce(async () => {
      registeredFirst = s.secrets.includes('01012345678');
      return { ok: false, error: 'The form has no visible "name" field; the page may have changed.' };
    });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    expect(registeredFirst).toBe(true);
    expect(out.ok).toBe(false);
  });

  it('never puts a value in the message', async () => {
    const s = setup({ profiles: [granted()] });

    const out = await runIdentityFill({ browser: s.browser, mode: 'agent' }, s.deps);

    for (const v of ['홍길동', '01012345678', '12345678', '19900101']) expect(out.message).not.toContain(v);
    expect(out.message).toContain('내 정보');
  });
});
