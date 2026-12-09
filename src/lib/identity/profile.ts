/**
 * Identity profiles: the name, birth date and phone number that Korean identity-verification
 * forms (간편인증, PASS) ask for, plus which certificate or carrier to pick there.
 *
 * Profiles live inside the encrypted vault. Their values are never given to a model: a model
 * names a profile by its label, and the extension writes the values into the page itself.
 */
import { isAllowedSecretOrigin, normalizeOrigin } from '../vault/store';

export type Carrier = 'SKT' | 'KT' | 'LGU' | 'SKT_MVNO' | 'KT_MVNO' | 'LGU_MVNO';
export const CARRIERS: readonly Carrier[] = ['SKT', 'KT', 'LGU', 'SKT_MVNO', 'KT_MVNO', 'LGU_MVNO'];

/** The private certificates the government 간편인증 window offers. Each site shows its own subset. */
export type SimpleAuthProvider =
  | 'pass'
  | 'banksalad'
  | 'toss'
  | 'naver'
  | 'nh'
  | 'kb'
  | 'samsungpass'
  | 'ibk'
  | 'kakao'
  | 'shinhan'
  | 'hana'
  | 'woori'
  | 'kakaobank';
export const SIMPLE_AUTH_PROVIDERS: readonly SimpleAuthProvider[] = [
  'pass',
  'banksalad',
  'toss',
  'naver',
  'nh',
  'kb',
  'samsungpass',
  'ibk',
  'kakao',
  'shinhan',
  'hana',
  'woori',
  'kakaobank',
];

export type PassMethod = 'app' | 'sms';
export type Gender = 'M' | 'F';

/** "Fill without asking" for one site, with the consent boxes the user saw when granting it. */
export interface AutoFillGrant {
  origin: string;
  consentHash: string;
}

export interface IdentityProfile {
  id: string;
  /** Shown to the model so it can name the profile; must not hold the name or number itself. */
  label: string;
  name: string;
  /** YYYYMMDD */
  birthDate: string;
  /** Digits only, e.g. 01012345678 */
  phone: string;
  carrier?: Carrier;
  gender?: Gender;
  /** Certificates to use in 간편인증, most preferred first. */
  simpleAuthProviders: SimpleAuthProvider[];
  passMethod?: PassMethod;
  /** Sites this profile may be filled on. */
  origins: string[];
  /** Sites it is filled on without asking (each also in `origins`). */
  autoFill: AutoFillGrant[];
  /** The one the user uses unless they pick another: offered first, and filled by the fill button without choosing. */
  isDefault?: boolean;
}

/** The pieces of a profile a form field can take. */
export type DerivedKey = 'name' | 'birth8' | 'birth6' | 'phone' | 'phonePrefix' | 'phoneRest' | 'phoneMid' | 'phoneLast' | 'rrn7' | 'carrier';

const PHONE_RE = /^01\d{8,9}$/;

function isRealDate(yyyymmdd: string): boolean {
  if (!/^\d{8}$/.test(yyyymmdd)) return false;
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  if (y < 1900 || y > new Date().getFullYear()) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Why this profile cannot be saved, or undefined when it is fine. `others` are the profiles already stored. */
export function profileError(p: IdentityProfile, others: readonly IdentityProfile[] = []): string | undefined {
  const label = p.label.trim();
  if (!label) return 'Label is required.';
  if (others.some((o) => o.id !== p.id && o.label.trim().toLowerCase() === label.toLowerCase())) return `A profile labelled "${label}" already exists.`;
  if (!p.name.trim()) return 'Name is required.';
  const labelDigits = label.replace(/\D/g, '');
  const inLabel = (digits: string) => digits.length >= 6 && labelDigits.includes(digits);
  if (label.includes(p.name.trim()) || inLabel(p.phone) || inLabel(p.phone.slice(-8)) || inLabel(p.birthDate) || inLabel(p.birthDate.slice(2))) return 'The label is shown to the AI: do not put the name, birth date or phone number in the label.';
  if (!isRealDate(p.birthDate)) return 'Birth date must be a real date as 8 digits (YYYYMMDD).';
  if (!PHONE_RE.test(p.phone)) return 'Phone number must be 10 or 11 digits starting with 01.';
  if (!p.origins.length) return 'At least one allowed site is required.';
  const bad = p.origins.find((o) => !isAllowedSecretOrigin(o));
  if (bad !== undefined) return `Allowed sites must be https:// (http:// only for localhost); rejected "${bad}".`;
  const stray = p.autoFill.find((g) => !p.origins.includes(g.origin));
  if (stray) return `"${stray.origin}" is pre-approved but not an allowed site.`;
  return undefined;
}

function strings(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

/** A stored profile checked field by field: anything malformed is dropped rather than trusted. */
export function sanitizeProfile(raw: unknown): IdentityProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.label !== 'string' || typeof r.name !== 'string') return null;
  if (typeof r.birthDate !== 'string' || typeof r.phone !== 'string') return null;
  const origins = [...new Set(strings(r.origins).map(normalizeOrigin).filter((o) => o && isAllowedSecretOrigin(o)))];
  const autoFill = (Array.isArray(r.autoFill) ? r.autoFill : [])
    .map((g): AutoFillGrant | null => {
      if (!g || typeof g !== 'object') return null;
      const origin = normalizeOrigin(String((g as AutoFillGrant).origin ?? ''));
      const hash = (g as AutoFillGrant).consentHash;
      return origin && origins.includes(origin) && typeof hash === 'string' ? { origin, consentHash: hash } : null;
    })
    .filter((g): g is AutoFillGrant => !!g);
  const profile: IdentityProfile = {
    id: r.id,
    label: r.label,
    name: r.name,
    birthDate: r.birthDate,
    phone: r.phone,
    carrier: CARRIERS.includes(r.carrier as Carrier) ? (r.carrier as Carrier) : undefined,
    gender: r.gender === 'M' || r.gender === 'F' ? r.gender : undefined,
    simpleAuthProviders: strings(r.simpleAuthProviders).filter((x): x is SimpleAuthProvider => SIMPLE_AUTH_PROVIDERS.includes(x as SimpleAuthProvider)),
    passMethod: r.passMethod === 'app' || r.passMethod === 'sms' ? r.passMethod : undefined,
    origins,
    autoFill,
    ...(r.isDefault === true ? { isDefault: true } : {}),
  };
  return isRealDate(profile.birthDate) && PHONE_RE.test(profile.phone) && profile.name.trim() && profile.label.trim() ? profile : null;
}

export function sanitizeProfiles(raw: readonly unknown[]): IdentityProfile[] {
  return raw.map(sanitizeProfile).filter((p): p is IdentityProfile => !!p);
}

/** The seventh digit of a resident number: 1/2 for people born in the 1900s, 3/4 for the 2000s. */
function rrn7(birthDate: string, gender?: Gender): string {
  if (!gender) return '';
  const century2000 = Number(birthDate.slice(0, 4)) >= 2000;
  if (gender === 'M') return century2000 ? '3' : '1';
  return century2000 ? '4' : '2';
}

/** Every form-ready piece of a profile. A piece the profile cannot provide is an empty string. */
export function deriveValues(p: IdentityProfile): Record<DerivedKey, string> {
  const rest = p.phone.slice(3);
  return {
    name: p.name.trim(),
    birth8: p.birthDate,
    birth6: p.birthDate.slice(2),
    phone: p.phone,
    phonePrefix: p.phone.slice(0, 3),
    phoneRest: rest,
    phoneMid: rest.slice(0, rest.length - 4),
    phoneLast: rest.slice(-4),
    rrn7: rrn7(p.birthDate, p.gender),
    carrier: p.carrier ?? '',
  };
}

/** Shorter digit runs ("1234") also occur as ordinary page text: masking them would garble what the model reads. */
const MIN_MASKED_DIGITS = 6;
const MIN_MASKED_NAME = 3;

/**
 * The spellings of a profile's values that are masked out of everything a model sees.
 * Short pieces are left out on purpose; the filled fields themselves are hidden element by element.
 */
export function identityMaskValues(p: IdentityProfile): string[] {
  const v = deriveValues(p);
  const y = p.birthDate.slice(0, 4);
  const m = p.birthDate.slice(4, 6);
  const d = p.birthDate.slice(6, 8);
  const digits = [
    v.phone,
    `${v.phonePrefix}-${v.phoneMid}-${v.phoneLast}`,
    `${v.phonePrefix} ${v.phoneMid} ${v.phoneLast}`,
    `${v.phonePrefix}.${v.phoneMid}.${v.phoneLast}`,
    v.phoneRest,
    `${v.phoneMid}-${v.phoneLast}`,
    `+82${v.phone.slice(1)}`,
    `+82 ${v.phone.slice(1, 3)}-${v.phoneMid}-${v.phoneLast}`,
    v.birth8,
    `${y}-${m}-${d}`,
    `${y}.${m}.${d}`,
    `${y}/${m}/${d}`,
    `${y}년 ${Number(m)}월 ${Number(d)}일`,
    v.birth6,
  ].filter((s) => s.replace(/\D/g, '').length >= MIN_MASKED_DIGITS);
  const name = v.name.length >= MIN_MASKED_NAME ? [v.name] : [];
  return [...new Set([...name, ...digits])];
}

/** A hint of each value for the approval card: enough to recognise the profile, not enough to read it. */
export function maskedPreview(p: IdentityProfile): { name: string; birth: string; phone: string } {
  const name = p.name.trim();
  const shownName = name.length <= 1 ? '*' : name.length === 2 ? `${name[0]}*` : `${name[0]}${'*'.repeat(name.length - 2)}${name[name.length - 1]}`;
  return {
    name: shownName,
    birth: `${p.birthDate.slice(0, 4)}****`,
    phone: `${p.phone.slice(0, 3)}-****-${p.phone.slice(-4)}`,
  };
}

/** A short fingerprint of the consent boxes shown when "always allow" was granted (FNV-1a; change detection, not security). */
export function consentHash(labels: readonly string[]): string {
  const text = [...labels].map((l) => l.replace(/\s+/g, ' ').trim()).sort().join('\n');
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function profilesForOrigin(profiles: readonly IdentityProfile[], origin: string): IdentityProfile[] {
  const o = normalizeOrigin(origin);
  return o ? profiles.filter((p) => p.origins.includes(o)) : [];
}

/** The profile pre-approved on this site and its grant. Only one profile can be pre-approved per site. */
export function grantedProfile(profiles: readonly IdentityProfile[], origin: string): { profile: IdentityProfile; grant: AutoFillGrant } | undefined {
  const o = normalizeOrigin(origin);
  for (const profile of profiles) {
    const grant = profile.autoFill.find((g) => g.origin === o);
    if (o && grant && profile.origins.includes(o)) return { profile, grant };
  }
  return undefined;
}

/** Marks one profile as the default (none when `profileId` is null); there is never more than one. */
export function withDefault(profiles: readonly IdentityProfile[], profileId: string | null): IdentityProfile[] {
  return profiles.map(({ isDefault: _was, ...rest }) => (rest.id === profileId ? { ...rest, isDefault: true } : rest));
}

/** The user's default among these profiles, when they set one and it is among them. */
export function defaultProfile(profiles: readonly IdentityProfile[]): IdentityProfile | undefined {
  return profiles.find((p) => p.isDefault);
}

/** Pre-approves one profile on a site; any other profile's grant for that site is removed. */
export function withGrant(profiles: readonly IdentityProfile[], profileId: string, origin: string, hash: string): IdentityProfile[] {
  const o = normalizeOrigin(origin);
  return profiles.map((p) => {
    const rest = p.autoFill.filter((g) => g.origin !== o);
    return p.id === profileId && o && p.origins.includes(o) ? { ...p, autoFill: [...rest, { origin: o, consentHash: hash }] } : { ...p, autoFill: rest };
  });
}

export function withoutGrant(profiles: readonly IdentityProfile[], profileId: string, origin: string): IdentityProfile[] {
  const o = normalizeOrigin(origin);
  return profiles.map((p) => (p.id === profileId ? { ...p, autoFill: p.autoFill.filter((g) => g.origin !== o) } : p));
}

/** What a model may know about the stored profiles: labels and sites, never values. */
export interface IdentityHint {
  label: string;
  origins: string[];
}

export function identityHints(profiles: readonly IdentityProfile[]): IdentityHint[] {
  return profiles.map((p) => ({ label: p.label, origins: [...p.origins] }));
}
