import { useState } from 'react';
import { t } from '../../../lib/i18n';
import { groupLogins, loginEntries, loginError, loginKeyBase, type LoginError, type SavedLogin } from '../../../lib/vault/logins';
import { MIN_SECRET_LENGTH, parseOrigins, updateVaultEntries, type VaultEntry } from '../../../lib/vault/store';
import { Info } from './Info';

interface Draft {
  name: string;
  id: string;
  password: string;
  origins: string;
}

const EMPTY: Draft = { name: '', id: '', password: '', origins: '' };
const HIDDEN = '••••••';

function errorText(code: LoginError): string {
  switch (code) {
    case 'name':
      return t('이름을 입력하세요 (예: 네이버).', 'Enter a name (e.g. Shop account).');
    case 'id':
      return t('아이디를 입력하세요.', 'Enter the ID.');
    case 'password':
      return t(`비밀번호는 ${MIN_SECRET_LENGTH}자 이상이어야 합니다.`, `The password must be at least ${MIN_SECRET_LENGTH} characters.`);
    case 'origins':
      return t('로그인 페이지 주소를 입력하세요 (예: https://nid.naver.com).', 'Enter the login page address (e.g. https://example.com).');
    case 'insecure':
      return t('https:// 주소만 쓸 수 있습니다.', 'Only https:// addresses can be used.');
    case 'name-shows-id':
      return t('이름은 AI에게 보입니다. 이름에 아이디를 넣지 마세요.', 'The name is shown to the AI: do not put the ID in it.');
  }
}

interface LoginSectionProps {
  entries: VaultEntry[];
  onChange: (next: VaultEntry[]) => void;
}

/** Logins as the user thinks of them: one name, one ID, one password, the sites they belong to. */
export function LoginSection({ entries, onChange }: LoginSectionProps) {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  /** Key prefix of the login being edited; null while adding a new one. */
  const [editing, setEditing] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const [showPassword, setShowPassword] = useState(false);
  const [err, setErr] = useState('');
  const { logins } = groupLogins(entries);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const reset = () => {
    setDraft(EMPTY);
    setEditing(null);
    setShowPassword(false);
  };

  const store = async (change: (current: VaultEntry[]) => VaultEntry[]) => {
    setErr('');
    try {
      onChange(await updateVaultEntries(change));
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };

  const withoutLogin = (list: VaultEntry[], base: string) => {
    const keys = new Set(loginEntries({ base, name: '', id: '', password: '', origins: [] }).map((e) => e.key));
    return list.filter((e) => !keys.has(e.key));
  };

  const onSave = async () => {
    const origins = parseOrigins(draft.origins);
    const login: SavedLogin = {
      base: editing ?? loginKeyBase(origins[0] ?? '', entries.map((e) => e.key)),
      name: draft.name.trim(),
      id: draft.id.trim(),
      password: draft.password,
      origins,
    };
    const why = loginError(login);
    if (why) return setErr(errorText(why));
    if (await store((current) => [...withoutLogin(current, login.base), ...loginEntries(login)])) reset();
  };

  const onEdit = (login: SavedLogin) => {
    setErr('');
    setEditing(login.base);
    setDraft({ name: login.name, id: login.id, password: login.password, origins: login.origins.join('\n') });
  };

  const onDelete = async (base: string) => {
    if (await store((current) => withoutLogin(current, base)) && editing === base) reset();
  };

  const toggleReveal = (base: string) => setRevealed((cur) => new Set(cur.has(base) ? [...cur].filter((b) => b !== base) : [...cur, base]));

  return (
    <div data-testid="login-section">
      <h4>
        {t('로그인 정보 (아이디·비밀번호)', 'Logins (ID and password)')}
        <Info>
          {t(
            '아이디와 비밀번호를 한 번에 저장합니다. 적어 둔 사이트의 로그인 칸에만 들어갑니다. AI는 이름만 알고 비밀번호는 볼 수 없습니다(아이디는 입력된 뒤 화면에서 읽을 수 있습니다).',
            'Save an ID and its password together. They are filled only on the sites you list. The AI knows the name and never sees the password (it can read the ID on the page once it is filled in).',
          )}
        </Info>
      </h4>

      {logins.map((login) => {
        const shown = revealed.has(login.base);
        return (
          <div key={login.base} className="card" data-testid="login-entry">
            <div className="card-head">
              <b>{login.name}</b>
              <span className="spacer" />
              <button className="ghost small-btn" data-testid="login-reveal" onClick={() => toggleReveal(login.base)}>
                {shown ? t('숨기기', 'Hide') : t('보기', 'Show')}
              </button>
              <button className="ghost small-btn" data-testid="login-edit" onClick={() => onEdit(login)}>
                {t('수정', 'Edit')}
              </button>
              <button className="ghost small-btn" data-testid="login-delete" onClick={() => onDelete(login.base)} aria-label={t('삭제', 'Delete')}>
                ×
              </button>
            </div>
            <div className="small" data-testid="login-values">
              {t('아이디', 'ID')}: {shown ? login.id : HIDDEN} · {t('비밀번호', 'Password')}: {shown ? login.password : HIDDEN}
            </div>
            <small className="muted">{login.origins.join(', ')}</small>
            <br />
            <small className="muted" title={t('AI와 자동화에서 이 이름으로 부릅니다', 'The AI and automation cases refer to it by these keys')}>
              {login.base}_id · {login.base}_pw
            </small>
          </div>
        );
      })}

      <div className="card">
        {editing && <div className="small muted">{t('수정 중', 'Editing')}</div>}
        <div className="row tight">
          <input data-testid="login-name" value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder={t('이름 (예: 네이버) — AI에게 보임', 'Name (e.g. Shop account) — shown to the AI')} />
        </div>
        <div className="row tight" style={{ marginTop: 6 }}>
          <input data-testid="login-id" value={draft.id} onChange={(e) => set('id', e.target.value)} placeholder={t('아이디', 'ID')} autoComplete="off" />
          <input
            data-testid="login-password"
            type={showPassword ? 'text' : 'password'}
            value={draft.password}
            onChange={(e) => set('password', e.target.value)}
            placeholder={t('비밀번호', 'Password')}
            autoComplete="new-password"
          />
          <button type="button" className="ghost small-btn" data-testid="login-password-toggle" onClick={() => setShowPassword((v) => !v)}>
            {showPassword ? t('숨기기', 'Hide') : t('보기', 'Show')}
          </button>
        </div>
        <div className="row tight" style={{ marginTop: 6 }}>
          <textarea
            data-testid="login-origins"
            rows={2}
            value={draft.origins}
            onChange={(e) => set('origins', e.target.value)}
            placeholder={t('로그인 페이지 주소 (예: https://nid.naver.com) — 여기서만 입력됩니다', 'Login page address (e.g. https://example.com) — filled only there')}
          />
          <button data-testid="login-save-btn" onClick={onSave}>
            {editing ? t('저장', 'Save') : t('추가', 'Add')}
          </button>
          {editing && (
            <button className="ghost" data-testid="login-cancel-btn" onClick={reset}>
              {t('취소', 'Cancel')}
            </button>
          )}
        </div>
        <small className="muted">
          {t(
            '주소가 정확히 같은 사이트에서만 입력됩니다. 비슷하게 생긴 가짜 주소에는 들어가지 않습니다.',
            'Filled only on a site whose address matches exactly, never on a look-alike address.',
          )}
        </small>
      </div>
      {err && (
        <div className="attach-error" data-testid="login-error">
          {err}
        </div>
      )}
    </div>
  );
}
