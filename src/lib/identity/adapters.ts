/**
 * Site adapters: where each identity-verification form keeps its fields.
 *
 * An adapter is plain data (selectors and labels) because it is passed into the page with
 * chrome.scripting, which serializes its arguments. Which field takes which value is decided
 * here, in code, and never by a model: a page cannot talk the AI into putting a name elsewhere.
 * A site without an adapter is never filled.
 */
import { normalizeOrigin } from '../vault/store';
import type { Carrier, DerivedKey, SimpleAuthProvider } from './profile';

export interface IdentityFieldSpec {
  selector: string;
  value: DerivedKey;
  kind: 'text' | 'select';
  /** Skipped when the form does not show it (the carrier select appears only for some certificates). */
  optional?: boolean;
  /** select: the option text for each value, when it differs from the value itself. */
  options?: Record<string, string>;
}

export interface IdentityConsentSpec {
  selector: string;
  label: string;
  /** Only required consents are ever ticked. */
  required: boolean;
}

export interface IdentityAdapter {
  id: string;
  title: string;
  /** Exact sites the form is filled on. */
  origins: string[];
  /** Host endings it is also filled on, over https only (".go.kr": a domain only government bodies can register). */
  originSuffixes?: string[];
  /** Present and visible only when the form is on screen. */
  detect: string;
  /** The certificate picker, when the form has one. */
  provider?: {
    item: string;
    label: string;
    selectedClass: string;
    /** The texts each certificate may be shown as. */
    names: Partial<Record<SimpleAuthProvider, string[]>>;
  };
  fields: IdentityFieldSpec[];
  /** The element all consent checkboxes sit in; a checkbox there that is not listed below is "unknown". */
  consentScope?: string;
  /** "Agree to all": never clicked, since it may also tick optional consents. */
  consentAll?: string;
  consents: IdentityConsentSpec[];
  submit?: { selector: string; text: string };
  /** Things the user must do first (CAPTCHA, a field we do not store): fill, but never submit. */
  blockers?: { selector: string; label: string }[];
}

const CARRIER_OPTIONS: Record<Carrier, string> = {
  SKT: 'SKT',
  KT: 'KT',
  LGU: 'LGU+',
  SKT_MVNO: 'SKT알뜰폰',
  KT_MVNO: 'KT알뜰폰',
  LGU_MVNO: 'LGU+알뜰폰',
};

/**
 * 행정안전부 간편인증 (OACX). Some sites open it as a window of its own (easysign.anyid.go.kr);
 * 정부24 draws the same form inside its own login page (plus.gov.kr), with the same selectors but
 * its own set of consents. Both were read live on 2026-12-09.
 *
 * Government sites share this form, so it is filled on every https site under .go.kr, which only
 * government bodies can register: a look-alike cannot get such an address. Government sites on
 * other domains are listed one by one. No other site is filled, and users cannot add sites.
 */
export const EASYSIGN_ADAPTER: IdentityAdapter = {
  id: 'easysign',
  title: '간편인증',
  origins: ['https://plus.gov.kr'],
  originSuffixes: ['.go.kr'],
  detect: '#oacx_name',
  provider: {
    item: 'ul.oacx-scroll-y > li',
    label: '.label-nm',
    selectedClass: 'selected',
    names: {
      pass: ['통신사PASS', 'PASS'],
      banksalad: ['뱅크샐러드'],
      toss: ['토스'],
      naver: ['네이버'],
      nh: ['NH인증서'],
      kb: ['국민인증서', 'KB국민인증서'],
      samsungpass: ['삼성패스'],
      ibk: ['IBK인증서'],
      kakao: ['카카오톡'],
      shinhan: ['신한인증서'],
      hana: ['하나인증서'],
      woori: ['우리인증서'],
      kakaobank: ['카카오뱅크'],
    },
  },
  fields: [
    { selector: '#oacx_name', value: 'name', kind: 'text' },
    { selector: '#oacx_birth', value: 'birth8', kind: 'text' },
    { selector: 'select[data-id="oacx_phone0"]', value: 'carrier', kind: 'select', optional: true, options: CARRIER_OPTIONS },
    { selector: 'select[data-id="oacx_phone1"]', value: 'phonePrefix', kind: 'select' },
    { selector: '#oacx_phone2', value: 'phoneRest', kind: 'text' },
  ],
  consentScope: 'dl.agree',
  consentAll: '#totalAgree',
  consents: [
    { selector: '#privacy', label: '개인정보 수집ㆍ이용 동의', required: true },
    { selector: '#policy3', label: '개인정보 제3자 제공 동의', required: true },
    { selector: '#policy4', label: '서비스이용약관 동의', required: true },
    { selector: '#terms', label: '고유식별정보처리동의', required: true },
  ],
  submit: { selector: '.btnArea button.sky', text: '인증 요청' },
  blockers: [{ selector: 'li.oacx-ssn', label: '주민등록번호' }],
};

export const IDENTITY_ADAPTERS: readonly IdentityAdapter[] = [EASYSIGN_ADAPTER];

/** True when the adapter's form may be filled on this site. The page-side code repeats this check on its own address. */
export function adapterAllows(adapter: IdentityAdapter, origin: string): boolean {
  const o = normalizeOrigin(origin);
  if (!o) return false;
  if (adapter.origins.includes(o)) return true;
  if (!o.startsWith('https://')) return false;
  const host = new URL(o).hostname;
  return (adapter.originSuffixes ?? []).some((suffix) => host.endsWith(suffix));
}

/**
 * The adapters narrowed to one site the user themselves confirmed, for a site that is not a
 * government one. Only the fill button uses this, after showing the address: a model never can.
 * The page-side check then accepts exactly that site, so a page that moved on is not filled.
 */
export function adaptersForConfirmedSite(origin: string, adapters: readonly IdentityAdapter[] = IDENTITY_ADAPTERS): IdentityAdapter[] {
  const o = normalizeOrigin(origin);
  if (!o.startsWith('https://')) return [];
  return adapters.map((a) => ({ ...a, origins: [o], originSuffixes: [] }));
}

export function adaptersForOrigin(origin: string, adapters: readonly IdentityAdapter[] = IDENTITY_ADAPTERS): IdentityAdapter[] {
  return adapters.filter((a) => adapterAllows(a, origin));
}

/** The page texts to look for, in the profile's order of preference. */
export function providerNames(adapter: IdentityAdapter, preferred: readonly SimpleAuthProvider[]): string[][] {
  const names = adapter.provider?.names;
  if (!names) return [];
  return preferred.map((id) => names[id] ?? []).filter((list) => list.length > 0);
}
