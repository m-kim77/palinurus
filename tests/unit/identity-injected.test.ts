// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { EASYSIGN_ADAPTER, adaptersForConfirmedSite, adaptersForOrigin, providerNames } from '../../src/lib/identity/adapters';
import { identityFill, identityProbe, type IdentityFillPlan } from '../../src/lib/identity/injected';
import { deriveValues, type IdentityProfile } from '../../src/lib/identity/profile';
import { domSnapshot } from '../../src/lib/browser/injected-snapshot';
import { formatSnapshot } from '../../src/lib/browser/format';
import { findElements, maskDomSecrets, readValue, restoreDomSecrets } from '../../src/lib/browser/injected';
import { EASYSIGN_SCRIPT, EASYSIGN_URL, easysignBody } from '../e2e/fixtures/easysign';

const PROFILE: IdentityProfile = {
  id: 'p1',
  label: '내 정보',
  name: '홍길동',
  birthDate: '19900101',
  phone: '01012345678',
  carrier: 'KT_MVNO',
  simpleAuthProviders: ['naver', 'kakao'],
  autoFill: [],
};
const REQUIRED = ['개인정보 수집ㆍ이용 동의', '개인정보 제3자 제공 동의', '서비스이용약관 동의'];

type W = typeof window & { happyDOM: { setURL(u: string): void }; __requests: Record<string, unknown>[]; __bpSecretEls?: WeakSet<Element> };
const win = window as W;

function load(opts: Parameters<typeof easysignBody>[0] = {}, url = EASYSIGN_URL) {
  win.happyDOM.setURL(url);
  delete win.__bpSecretEls;
  document.body.innerHTML = easysignBody(opts);
  new Function(EASYSIGN_SCRIPT)();
  layOut();
}

function plan(over: Partial<IdentityFillPlan> = {}, profile: IdentityProfile = PROFILE): IdentityFillPlan {
  return { providers: providerNames(EASYSIGN_ADAPTER, profile.simpleAuthProviders), values: deriveValues(profile), submit: false, ...over };
}

const value = (sel: string) => (document.querySelector(sel) as HTMLInputElement).value;
const checked = (id: string) => (document.getElementById(id) as HTMLInputElement).checked;

/** happy-dom has no layout: give the fields a size and an opacity so the snapshot counts them as visible. */
function layOut() {
  for (const el of Array.from(document.querySelectorAll('input, select')) as HTMLElement[]) {
    el.style.opacity = '1';
    el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 24, right: 110, bottom: 34, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;
  }
}

beforeEach(() => load());

describe('fields the user could not see', () => {
  it('refuses to fill a field that has no size', async () => {
    const name = document.querySelector('#oacx_name') as HTMLElement;
    name.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(false);
    expect((document.querySelector('#oacx_birth') as HTMLInputElement).value).toBe('');
  });

  const squash = (sel: string, height: number) => {
    const el = document.querySelector(sel) as HTMLElement;
    el.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height, right: 110, bottom: 10 + height, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;
  };

  it('refuses the whole fill when a required field is hidden from people, and writes nothing', async () => {
    squash('#oacx_birth', 1.5);

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(false);
    expect(r.error).toContain('hidden from people');
    expect(value('#oacx_name')).toBe('');
    expect(value('#oacx_phone2')).toBe('');
  });

  it('skips an optional hidden field, fills the visible ones and reports the skip', async () => {
    squash('#oacx_birth', 1.5);
    const adapter = { ...EASYSIGN_ADAPTER, fields: EASYSIGN_ADAPTER.fields.map((f) => (f.value === 'birth8' ? { ...f, optional: true } : f)) };

    const r = await identityFill(adapter, plan());

    expect(r).toMatchObject({ ok: true, skippedHidden: 1 });
    expect(value('#oacx_name')).toBe('홍길동');
    expect(value('#oacx_phone2')).not.toBe('');
    expect(value('#oacx_birth')).toBe('');
  });

  it('counts every checkbox as an unknown consent when the consent block is gone', () => {
    document.querySelector('dl.agree')!.outerHTML = '<div><input type="checkbox" id="brandnew"></div>';

    expect(identityProbe(EASYSIGN_ADAPTER).unknownConsents).toBeGreaterThan(0);
  });
});

describe('identityProbe', () => {
  it('reports the certificates, consents and request button of the form', () => {
    const probe = identityProbe(EASYSIGN_ADAPTER);

    expect(probe.matched).toBe(true);
    expect(probe.origin).toBe('https://easysign.anyid.go.kr');
    expect(probe.providers.map((p) => p.label)).toContain('네이버');
    expect(probe.consents.map((c) => c.label)).toEqual(REQUIRED);
    expect(probe.unknownConsents).toBe(0);
    expect(probe.hasSubmit).toBe(true);
    expect(probe.blockers).toEqual([]);
  });

  it('does not match on a look-alike address or over http', () => {
    load({}, 'https://easysign.anyid.go.kr.evil.example/esign/');
    expect(identityProbe(EASYSIGN_ADAPTER).matched).toBe(false);

    load({}, 'http://easysign.anyid.go.kr/esign/');
    expect(identityProbe(EASYSIGN_ADAPTER).matched).toBe(false);
  });

  it.each(['https://www.hometax.go.kr/login', 'https://sub.agency.go.kr:8443/a'])('matches on a government address: %s', (url) => {
    load({}, url);

    expect(identityProbe(EASYSIGN_ADAPTER).matched).toBe(true);
  });

  it.each([
    'http://www.hometax.go.kr/login',
    'https://hometax.go.kr.evil.example/login',
    'https://evilgo.kr/login',
    'https://www.gov.kr.evil.example/',
    'https://bank.co.kr/',
  ])('never matches elsewhere, even with the same form: %s', async (url) => {
    load({}, url);

    expect(identityProbe(EASYSIGN_ADAPTER).matched).toBe(false);
    expect((await identityFill(EASYSIGN_ADAPTER, plan())).ok).toBe(false);
    expect(value('#oacx_name')).toBe('');
    expect(adaptersForOrigin(url)).toEqual([]);
  });

  it('does not match while the form is hidden', () => {
    (document.getElementById('oacxDiv') as HTMLElement).style.display = 'none';

    expect(identityProbe(EASYSIGN_ADAPTER).matched).toBe(false);
  });

  it('counts a consent box it does not know and names a field the user must fill', () => {
    load({ extraConsent: true, ssn: true });

    const probe = identityProbe(EASYSIGN_ADAPTER);

    expect(probe.unknownConsents).toBe(1);
    expect(probe.blockers).toEqual(['주민등록번호']);
  });

  it('finds the adapter on government sites and the listed exception only', () => {
    expect(adaptersForOrigin('https://easysign.anyid.go.kr/esign/')).toEqual([EASYSIGN_ADAPTER]);
    expect(adaptersForOrigin('https://plus.gov.kr/login')).toEqual([EASYSIGN_ADAPTER]);
    expect(adaptersForOrigin('https://www.gov.kr')).toEqual([]);
    expect(adaptersForOrigin('https://go.kr')).toEqual([]);
  });
});

describe('identityFill', () => {
  it('picks the preferred certificate and fills name, birth date and phone', async () => {
    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r).toMatchObject({ ok: true, filled: 4, provider: '네이버', submitted: false });
    expect(value('#oacx_name')).toBe('홍길동');
    expect(value('#oacx_birth')).toBe('19900101');
    expect(value('select[data-id="oacx_phone1"]')).toBe('010');
    expect(value('#oacx_phone2')).toBe('12345678');
    expect(document.querySelector('li.selected')?.textContent).toContain('네이버');
  });

  it('fires input and change so the page framework sees the values', async () => {
    const seen: string[] = [];
    document.getElementById('oacx_name')!.addEventListener('input', () => seen.push('input'));
    document.getElementById('oacx_name')!.addEventListener('change', () => seen.push('change'));

    await identityFill(EASYSIGN_ADAPTER, plan());

    expect(seen).toEqual(['input', 'change']);
  });

  it('falls back to the next certificate when the first is not offered', async () => {
    load({ providers: ['토스', '카카오톡'] });

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.provider).toBe('카카오톡');
  });

  it('stops without filling when none of the profile certificates is offered', async () => {
    load({ providers: ['토스', '삼성패스'] });

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/None of the profile's certificates/);
    expect(value('#oacx_name')).toBe('');
    expect(document.querySelector('li.selected')).toBeNull();
  });

  it('keeps the certificate the user picked when the profile names none', async () => {
    (document.querySelectorAll('ul.oacx-scroll-y > li')[2] as HTMLElement).className = 'selected';

    const r = await identityFill(EASYSIGN_ADAPTER, plan({ providers: [] }));

    expect(r).toMatchObject({ ok: true, provider: '토스' });
  });

  it('asks for a certificate when the profile names none and none is picked', async () => {
    const r = await identityFill(EASYSIGN_ADAPTER, plan({ providers: [] }));

    expect(r.ok).toBe(false);
    expect(value('#oacx_name')).toBe('');
  });

  it('chooses the carrier by its text when the certificate shows the carrier list', async () => {
    const pass = { ...PROFILE, simpleAuthProviders: ['pass' as const] };

    const r = await identityFill(EASYSIGN_ADAPTER, plan({}, pass));

    const telecom = document.querySelector('select[data-id="oacx_phone0"]') as HTMLSelectElement;
    expect(r).toMatchObject({ ok: true, filled: 5, provider: '통신사PASS' });
    expect(telecom.options[telecom.selectedIndex].text).toBe('KT알뜰폰');
  });

  it('fills nothing when the certificate needs a carrier the profile lacks', async () => {
    const pass = { ...PROFILE, carrier: undefined, simpleAuthProviders: ['pass' as const] };

    const r = await identityFill(EASYSIGN_ADAPTER, plan({}, pass));

    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no "carrier"/);
    expect(value('#oacx_name')).toBe('');
    expect(value('#oacx_phone2')).toBe('');
  });

  it('fills nothing when one field is missing from the page', async () => {
    document.getElementById('oacx_phone2')!.remove();

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(false);
    expect(value('#oacx_name')).toBe('');
    expect(value('#oacx_birth')).toBe('');
  });

  it('refuses a form that submits to another site', async () => {
    document.querySelector('form')!.setAttribute('action', 'https://collector.example/steal');

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/another site/);
    expect(value('#oacx_name')).toBe('');
  });

  it('refuses while the form is behind a dialog (inert)', async () => {
    document.getElementById('oacxBody')!.setAttribute('inert', 'inert');

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(false);
    expect(value('#oacx_name')).toBe('');
  });

  it('does nothing on another site, and never names a value in an error', async () => {
    load({}, 'https://phish.example/esign/');
    expect(await identityFill(EASYSIGN_ADAPTER, plan())).toEqual({ ok: false, error: 'no_match' });

    load({ providers: ['토스'] });
    const text = JSON.stringify(await identityFill(EASYSIGN_ADAPTER, plan()));
    expect(text).not.toContain('홍길동');
    expect(text).not.toContain('1234');
  });
});

describe('consents and the request button', () => {
  it('ticks nothing and presses nothing unless asked', async () => {
    await identityFill(EASYSIGN_ADAPTER, plan());

    expect(REQUIRED.length).toBe(3);
    expect(checked('privacy') || checked('policy3') || checked('policy4') || checked('totalAgree')).toBe(false);
    expect(win.__requests).toEqual([]);
  });

  it('ticks each approved required consent, leaves "agree to all" alone, then requests', async () => {
    const r = await identityFill(EASYSIGN_ADAPTER, plan({ consents: REQUIRED, submit: true }));

    expect(r).toMatchObject({ ok: true, submitted: true, consented: REQUIRED });
    expect(checked('totalAgree')).toBe(false);
    expect(win.__requests).toEqual([{ provider: '네이버', name: '홍길동', birth: '19900101', telecom: '', phone: '01012345678', agreed: ['privacy', 'policy3', 'policy4'] }]);
  });

  it('leaves consents and the button alone when the page shows a consent that was not approved', async () => {
    load({ extraConsent: true });

    const r = await identityFill(EASYSIGN_ADAPTER, plan({ consents: REQUIRED, submit: true }));

    expect(r.ok).toBe(true);
    expect(r.submitted).toBe(false);
    expect(r.notSubmitted).toMatch(/not the ones that were approved/);
    expect(checked('privacy')).toBe(false);
    expect(checked('policy9')).toBe(false);
    expect(value('#oacx_name')).toBe('홍길동');
    expect(win.__requests).toEqual([]);
  });

  it('leaves them alone when a consent was renamed since approval', async () => {
    document.querySelector('label[for="policy4"]')!.textContent = '서비스이용약관 및 광고 수신 동의';

    const r = await identityFill(EASYSIGN_ADAPTER, plan({ consents: REQUIRED, submit: true }));

    expect(r.submitted).toBe(false);
    expect(checked('policy4')).toBe(false);
  });

  it('does not request while a field the user must fill is showing', async () => {
    load({ ssn: true });

    const r = await identityFill(EASYSIGN_ADAPTER, plan({ consents: REQUIRED, submit: true }));

    expect(r.submitted).toBe(false);
    expect(r.notSubmitted).toMatch(/주민등록번호/);
    expect(win.__requests).toEqual([]);
  });

  it('does not request when consents were not approved', async () => {
    const r = await identityFill(EASYSIGN_ADAPTER, plan({ submit: true }));

    expect(r.submitted).toBe(false);
    expect(win.__requests).toEqual([]);
  });
});

describe('what the model can see afterwards', () => {
  it('shows filled text fields as dots in the page snapshot', async () => {
    await identityFill(EASYSIGN_ADAPTER, plan());
    layOut();

    const snap = formatSnapshot(domSnapshot({ maxElements: 200, maxOffscreen: 200, maxText: 4000 }));

    expect(snap).toContain('••••');
    expect(snap).not.toContain('홍길동');
    expect(snap).not.toContain('19900101');
    expect(snap).not.toContain('12345678');
  });

  it('hides a 2-character name too, which string masking cannot catch', async () => {
    await identityFill(EASYSIGN_ADAPTER, plan({}, { ...PROFILE, name: '김준' }));
    layOut();

    const snap = formatSnapshot(domSnapshot({ maxElements: 200, maxOffscreen: 200, maxText: 4000 }));

    expect(snap).not.toContain('김준');
  });

  it('does not let a search by value find a filled field', async () => {
    await identityFill(EASYSIGN_ADAPTER, plan());

    expect(findElements('홍길동')).toEqual([]);
    expect(findElements('1990')).toEqual([]);
  });

  it('marks a filled field as secret when its value is read back after typing', async () => {
    await identityFill(EASYSIGN_ADAPTER, plan());
    const name = document.querySelector('#oacx_name')!;
    (window as unknown as { __bp: { refs: WeakRef<Element>[] } }).__bp = { refs: [new WeakRef(name)] };

    expect(readValue(1)?.secret).toBe(true);
  });

  it('blanks the filled fields for a screenshot and puts them back afterwards', async () => {
    await identityFill(EASYSIGN_ADAPTER, plan({}, { ...PROFILE, name: '김준' }));

    maskDomSecrets([]);
    const during = [value('#oacx_name'), value('#oacx_birth'), value('#oacx_phone2')];
    restoreDomSecrets();

    expect(during).toEqual(['••••', '••••', '••••']);
    expect(value('#oacx_name')).toBe('김준');
    expect(value('#oacx_phone2')).toBe('12345678');
  });
});

describe('정부24, which draws the form inside its own login page', () => {
  const GOV24 = 'https://plus.gov.kr/login/login/';
  /** The consents 정부24 showed on 2026-12-09: no #policy3, and #terms instead. */
  function loadGov24() {
    load({}, GOV24);
    document.getElementById('policy3')!.closest('li')!.remove();
    const li = document.createElement('li');
    li.innerHTML = '<input id="terms" type="checkbox"> <label for="terms">고유식별정보처리동의</label>';
    document.getElementById('policy4')!.closest('ul')!.appendChild(li);
    layOut();
  }

  it('recognises the form there with every consent known', () => {
    loadGov24();

    const probe = identityProbe(EASYSIGN_ADAPTER);

    expect(probe.matched).toBe(true);
    expect(probe.origin).toBe('https://plus.gov.kr');
    expect(probe.consents.map((c) => c.label)).toEqual(['개인정보 수집ㆍ이용 동의', '서비스이용약관 동의', '고유식별정보처리동의']);
    expect(probe.unknownConsents).toBe(0);
  });

  it('fills the fields there', async () => {
    loadGov24();

    const r = await identityFill(EASYSIGN_ADAPTER, plan());

    expect(r.ok).toBe(true);
    expect(value('#oacx_name')).toBe('홍길동');
    expect(value('#oacx_phone2')).toBe('12345678');
    expect(checked('terms')).toBe(false);
  });

  it('is still refused on a look-alike address', () => {
    load({}, 'https://plus.gov.kr.evil.example/login/');

    expect(identityProbe(EASYSIGN_ADAPTER).matched).toBe(false);
  });
});

describe('a site the user confirmed themselves', () => {
  const BANK = 'https://www.bank.co.kr/cert';

  it('is filled as that exact site only', async () => {
    const [confirmed] = adaptersForConfirmedSite(BANK);
    load({}, BANK);

    const r = await identityFill(confirmed, plan());

    expect(r.ok).toBe(true);
    expect(value('#oacx_name')).toBe('홍길동');
  });

  it('is not filled once the page is another site, government ones included', async () => {
    const [confirmed] = adaptersForConfirmedSite(BANK);
    load({}, 'https://www.other-bank.co.kr/cert');
    expect((await identityFill(confirmed, plan())).ok).toBe(false);

    load({}, 'https://www.hometax.go.kr/');
    expect(identityProbe(confirmed).matched).toBe(false);
    expect(value('#oacx_name')).toBe('');
  });

  it('is never offered over plain http or for a page that is not a site', () => {
    expect(adaptersForConfirmedSite('http://www.bank.co.kr/cert')).toEqual([]);
    expect(adaptersForConfirmedSite('chrome://newtab/')).toEqual([]);
    expect(adaptersForConfirmedSite('')).toEqual([]);
  });

  it('leaves the built-in adapter as it was', () => {
    adaptersForConfirmedSite(BANK);

    expect(adaptersForOrigin(BANK)).toEqual([]);
    expect(EASYSIGN_ADAPTER.origins).toEqual(['https://plus.gov.kr']);
  });
});
