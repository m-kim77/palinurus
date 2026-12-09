import { useCallback, useEffect, useState } from 'react';
import { adapterOrigins, identitySiteName } from '../../../lib/identity/adapters';
import { CARRIERS, maskedPreview, profileError, SIMPLE_AUTH_PROVIDERS, type Carrier, type Gender, type IdentityProfile, type PassMethod, type SimpleAuthProvider } from '../../../lib/identity/profile';
import { deleteIdentityProfile, loadIdentityProfiles, revokeAutoFill, saveIdentityProfile, setDefaultIdentityProfile } from '../../../lib/identity/store';
import { getLang, t } from '../../../lib/i18n';

const PROVIDER_NAMES: Record<SimpleAuthProvider, string> = {
  pass: '통신사PASS',
  banksalad: '뱅크샐러드',
  toss: '토스',
  naver: '네이버',
  nh: 'NH인증서',
  kb: '국민인증서',
  samsungpass: '삼성패스',
  ibk: 'IBK인증서',
  kakao: '카카오톡',
  shinhan: '신한인증서',
  hana: '하나인증서',
  woori: '우리인증서',
  kakaobank: '카카오뱅크',
};

const CARRIER_NAMES: Record<Carrier, string> = { SKT: 'SKT', KT: 'KT', LGU: 'LGU+', SKT_MVNO: 'SKT 알뜰폰', KT_MVNO: 'KT 알뜰폰', LGU_MVNO: 'LGU+ 알뜰폰' };

interface Draft {
  label: string;
  name: string;
  birthDate: string;
  phone: string;
  carrier: Carrier | '';
  gender: Gender | '';
  passMethod: PassMethod;
  providers: SimpleAuthProvider[];
  origins: string[];
}

const emptyDraft = (): Draft => ({ label: '', name: '', birthDate: '', phone: '', carrier: '', gender: '', passMethod: 'app', providers: [], origins: adapterOrigins() });

/** `editing`: the stored profile being changed. Its id stays, and its pre-approvals stay for the sites still allowed. */
function toProfile(d: Draft, editing?: IdentityProfile): IdentityProfile {
  const origins = [...d.origins];
  return {
    id: editing?.id ?? crypto.randomUUID(),
    label: d.label.trim(),
    name: d.name.trim(),
    birthDate: d.birthDate.replace(/\D/g, ''),
    phone: d.phone.replace(/\D/g, ''),
    carrier: d.carrier || undefined,
    gender: d.gender || undefined,
    passMethod: d.passMethod,
    simpleAuthProviders: d.providers,
    origins,
    autoFill: (editing?.autoFill ?? []).filter((g) => origins.includes(g.origin)),
  };
}

/** Why a profile cannot be saved, in the user's language. */
function errorText(p: IdentityProfile, others: readonly IdentityProfile[]): string | undefined {
  const why = profileError(p, others);
  if (!why) return undefined;
  if (/already exists/.test(why)) return t('같은 이름의 프로필이 이미 있습니다.', why);
  if (/Label is required/.test(why)) return t('프로필 이름을 입력하세요.', why);
  if (/Name is required/.test(why)) return t('이름을 입력하세요.', why);
  if (/shown to the AI/.test(why)) return t('프로필 이름은 AI에게 보입니다. 실명이나 전화번호를 쓰지 마세요.', why);
  if (/Birth date/.test(why)) return t('생년월일은 실제 날짜 8자리로 입력하세요 (예: 19900101).', why);
  if (/Phone number/.test(why)) return t('휴대폰 번호는 01로 시작하는 10~11자리 숫자로 입력하세요.', why);
  if (/At least one allowed site/.test(why)) return t('허용할 사이트를 하나 이상 입력하세요.', why);
  if (/Allowed sites must be https/.test(why)) return t('허용 사이트는 https:// 주소만 쓸 수 있습니다.', why);
  return why;
}

/** Identity profiles inside the unlocked vault: shown only as hints once saved. */
export function IdentitySection() {
  const [profiles, setProfiles] = useState<IdentityProfile[]>([]);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const [err, setErr] = useState('');
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const refresh = useCallback(async () => {
    setProfiles((await loadIdentityProfiles().catch(() => null)) ?? []);
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (action: () => Promise<IdentityProfile[]>) => {
    setErr('');
    try {
      setProfiles(await action());
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };

  const reset = () => {
    setDraft(emptyDraft());
    setEditingId(null);
  };

  const onSave = async () => {
    const profile = toProfile(draft, profiles.find((p) => p.id === editingId));
    const why = errorText(profile, profiles);
    if (why) return setErr(why);
    if (await run(() => saveIdentityProfile(profile))) reset();
  };

  const onEdit = (p: IdentityProfile) => {
    setErr('');
    setEditingId(p.id);
    setDraft({ label: p.label, name: p.name, birthDate: p.birthDate, phone: p.phone, carrier: p.carrier ?? '', gender: p.gender ?? '', passMethod: p.passMethod ?? 'app', providers: p.simpleAuthProviders, origins: [...p.origins] });
  };

  const onDelete = async (id: string) => {
    if ((await run(() => deleteIdentityProfile(id))) && editingId === id) reset();
  };

  const toggleReveal = (id: string) => setRevealed((cur) => new Set(cur.has(id) ? [...cur].filter((x) => x !== id) : [...cur, id]));

  const toggleProvider = (id: SimpleAuthProvider) => set('providers', draft.providers.includes(id) ? draft.providers.filter((x) => x !== id) : [...draft.providers, id]);

  // A Korean-only service: other languages see it only if profiles are already stored, so they can still be removed.
  if (getLang() !== 'ko' && !profiles.length && !editingId) return null;

  return (
    <div data-testid="identity-section">
      <h4>{t('본인정보 프로필 (간편인증)', 'Identity profiles (simple auth)')}</h4>
      <p className="hint small">
        {t(
          '간편인증 창에 넣을 이름·생년월일·휴대폰 번호입니다. 보관함 안에 암호화되어 저장되고, AI는 프로필 이름만 알 뿐 값은 볼 수 없습니다. 주민등록번호 뒷자리와 인증서 비밀번호는 저장하지 않습니다.',
          'The name, birth date and phone number for identity-verification forms. Stored encrypted in the vault; the AI knows only the profile label, never the values. Resident-number digits and certificate passwords are not stored.',
        )}
      </p>

      {profiles.map((p) => {
        const shown = revealed.has(p.id);
        const hint = shown ? { name: p.name, birth: p.birthDate, phone: p.phone } : maskedPreview(p);
        return (
          <div key={p.id} className="card" data-testid="identity-profile">
            <div className="card-head">
              <b>{p.label}</b>
              {p.isDefault && (
                <span className="tag" data-testid="identity-default-tag">
                  {t('기본', 'Default')}
                </span>
              )}
              <small className="muted">
                {hint.name} · {hint.birth} · {hint.phone}
              </small>
              <span className="spacer" />
              {profiles.length > 1 && (
                <button
                  className="ghost small-btn"
                  data-testid="identity-default"
                  title={t('여러 개 중 평소에 쓸 프로필입니다. 채우기 버튼은 고르지 않고 이 프로필로 채웁니다.', 'The one you normally use: the fill button uses it without asking which.')}
                  onClick={() => run(() => setDefaultIdentityProfile(p.isDefault ? null : p.id))}
                >
                  {p.isDefault ? t('기본 해제', 'Not default') : t('기본으로', 'Make default')}
                </button>
              )}
              <button className="ghost small-btn" data-testid="identity-reveal" onClick={() => toggleReveal(p.id)}>
                {shown ? t('숨기기', 'Hide') : t('보기', 'Show')}
              </button>
              <button className="ghost small-btn" data-testid="identity-edit" onClick={() => onEdit(p)}>
                {t('수정', 'Edit')}
              </button>
              <button className="ghost small-btn" data-testid="identity-delete" onClick={() => onDelete(p.id)} aria-label={t('삭제', 'Delete')}>
                ×
              </button>
            </div>
            <small className="muted">
              {p.simpleAuthProviders.map((id) => PROVIDER_NAMES[id]).join(' → ') || t('인증서 미지정', 'No certificate chosen')}
              {p.carrier ? ` · ${CARRIER_NAMES[p.carrier]}` : ''}
            </small>
            <br />
            <small className="muted">{p.origins.map(identitySiteName).join(', ')}</small>
            {p.autoFill.map((g) => (
              <div key={g.origin} className="row tight" data-testid="identity-grant">
                <small>{t(`묻지 않고 입력·동의·인증 요청: ${g.origin}`, `Fills, consents and requests without asking: ${g.origin}`)}</small>
                <span className="spacer" />
                <button className="ghost small-btn" data-testid="identity-revoke" onClick={() => run(() => revokeAutoFill(p.id, g.origin))}>
                  {t('해제', 'Revoke')}
                </button>
              </div>
            ))}
          </div>
        );
      })}

      <div className="card">
        {editingId && <div className="small muted">{t('수정 중', 'Editing')}</div>}
        <div className="row tight">
          <input data-testid="identity-label" value={draft.label} onChange={(e) => set('label', e.target.value)} placeholder={t('프로필 이름 (예: 내 정보) — 실명·번호 금지', 'Profile label (e.g. Mine) — not your name or number')} />
        </div>
        <div className="row tight" style={{ marginTop: 6 }}>
          <input data-testid="identity-name" value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder={t('이름', 'Name')} autoComplete="off" />
          <input data-testid="identity-birth" value={draft.birthDate} onChange={(e) => set('birthDate', e.target.value)} placeholder={t('생년월일 8자리', 'Birth date YYYYMMDD')} inputMode="numeric" maxLength={8} autoComplete="off" />
        </div>
        <div className="row tight" style={{ marginTop: 6 }}>
          <input data-testid="identity-phone" value={draft.phone} onChange={(e) => set('phone', e.target.value)} placeholder={t('휴대폰 번호 (숫자만)', 'Mobile number (digits)')} inputMode="numeric" maxLength={13} autoComplete="off" />
          <select data-testid="identity-carrier" value={draft.carrier} onChange={(e) => set('carrier', e.target.value as Carrier | '')}>
            <option value="">{t('통신사 (PASS에 필요)', 'Carrier (needed for PASS)')}</option>
            {CARRIERS.map((c) => (
              <option key={c} value={c}>
                {CARRIER_NAMES[c]}
              </option>
            ))}
          </select>
        </div>
        <div className="small muted" style={{ marginTop: 6 }}>
          {t('간편인증에 쓸 인증서 (누른 순서가 우선순위)', 'Certificates for simple auth (click order = priority)')}
        </div>
        <div className="identity-providers">
          {SIMPLE_AUTH_PROVIDERS.map((id) => {
            const rank = draft.providers.indexOf(id);
            return (
              <button key={id} type="button" className={rank >= 0 ? 'small-btn on' : 'ghost small-btn'} data-testid={`identity-provider-${id}`} aria-pressed={rank >= 0} onClick={() => toggleProvider(id)}>
                {rank >= 0 ? `${rank + 1}. ` : ''}
                {PROVIDER_NAMES[id]}
              </button>
            );
          })}
        </div>
        <small className="muted" style={{ display: 'block', marginTop: 8 }}>
          {t('채워도 되는 사이트 (여기서만 입력됩니다)', 'Sites it may be filled on (nowhere else)')}
        </small>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
          {adapterOrigins().map((origin) => (
            <label key={origin} className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                data-testid={`identity-site-${new URL(origin).hostname}`}
                checked={draft.origins.includes(origin)}
                onChange={(e) => set('origins', e.target.checked ? [...draft.origins, origin] : draft.origins.filter((o) => o !== origin))}
              />
              {identitySiteName(origin)}
            </label>
          ))}
        </div>
        <div className="row tight" style={{ marginTop: 6, justifyContent: 'flex-end' }}>
          <button data-testid="identity-add-btn" onClick={onSave}>
            {editingId ? t('저장', 'Save') : t('추가', 'Add')}
          </button>
          {editingId && (
            <button className="ghost" data-testid="identity-cancel-btn" onClick={reset}>
              {t('취소', 'Cancel')}
            </button>
          )}
        </div>
      </div>
      {err && (
        <div className="attach-error" data-testid="identity-error">
          {err}
        </div>
      )}
    </div>
  );
}
