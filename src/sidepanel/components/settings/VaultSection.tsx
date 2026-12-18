import { useCallback, useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import {
  DEFAULT_AUTO_LOCK_MINUTES,
  getVaultAutoLockMinutes,
  getVaultStatus,
  isAllowedSecretOrigin,
  loadVaultEntries,
  lockVault,
  MIN_PASSPHRASE_LENGTH,
  MIN_SECRET_LENGTH,
  parseOrigins,
  resetVault,
  setVaultAutoLockMinutes,
  setupVault,
  unlockVault,
  updateVaultEntries,
  type VaultEntry,
  type VaultKind,
  type VaultStatus,
} from '../../../lib/vault/store';
import { groupLogins } from '../../../lib/vault/logins';
import { PersonalSection } from './PersonalSection';
import { UserMaskSection } from './UserMaskSection';
import { IdentitySection } from './IdentitySection';
import { LoginSection } from './LoginSection';
import { Info } from './Info';

export function VaultSection() {
  const [status, setStatus] = useState<VaultStatus>('empty');
  /** Until the stored state is read, nothing is drawn: an unlocked vault must not flash "create a vault". */
  const [loaded, setLoaded] = useState(false);
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  const [passphrase, setPassphrase] = useState('');
  const [err, setErr] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const [autoLockMinutes, setAutoLockMinutes] = useState(DEFAULT_AUTO_LOCK_MINUTES);

  // Add/edit form state
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<VaultKind>('secret');
  const [origins, setOrigins] = useState('');
  const [value, setValue] = useState('');
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());

  const refresh = useCallback(async () => {
    const [st, mins] = await Promise.all([
      getVaultStatus().catch(() => 'empty' as VaultStatus),
      getVaultAutoLockMinutes().catch(() => DEFAULT_AUTO_LOCK_MINUTES),
    ]);
    setAutoLockMinutes(mins);
    setStatus(st);
    if (st === 'unlocked') {
      const list = await loadVaultEntries().catch(() => null);
      if (list) setEntries(list);
      else setStatus('locked');
    } else {
      setEntries([]);
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const onSetupOrUnlock = async () => {
    setErr('');
    try {
      if (status === 'empty') {
        await setupVault(passphrase);
        setEntries([]);
        setStatus('unlocked');
      } else {
        const list = await unlockVault(passphrase);
        setEntries(list);
        setStatus('unlocked');
      }
      setPassphrase('');
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const onAdd = async () => {
    setErr('');
    const k = key.trim();
    const parsedOrigins = parseOrigins(origins);
    if (!k) return setErr(t('키 이름을 입력하세요.', 'Enter a key name.'));
    if (!value) return setErr(t('값을 입력하세요.', 'Enter a value.'));
    if (kind === 'secret' && value.length < MIN_SECRET_LENGTH) {
      return setErr(
        t(
          `비밀값(secret)은 안전하게 가리기 위해 ${MIN_SECRET_LENGTH}자 이상이어야 합니다.`,
          `Secret values must be at least ${MIN_SECRET_LENGTH} characters so they can be masked safely.`,
        ),
      );
    }
    if (!parsedOrigins.length) return setErr(t('허용할 사이트 주소를 하나 이상 입력하세요 (예: https://example.com).', 'Enter at least one allowed site origin (e.g. https://example.com).'));
    if (kind === 'secret') {
      const badOrigin = parsedOrigins.find((o) => !isAllowedSecretOrigin(o));
      if (badOrigin) {
        return setErr(
          t(
            `비밀값(secret)은 https:// 사이트에서만 사용할 수 있습니다 (http://는 localhost, 127.0.0.1, [::1]만 허용): ${badOrigin}`,
            `Secrets require https:// origins (http:// is only allowed for localhost, 127.0.0.1, or [::1]): ${badOrigin}`,
          ),
        );
      }
    }
    const entry: VaultEntry = { key: k, label: label.trim() || k, value, kind, origins: parsedOrigins };
    try {
      const next = await updateVaultEntries((cur) => [...cur.filter((e) => e.key !== k), entry]);
      setEntries(next);
      setKey('');
      setLabel('');
      setOrigins('');
      setValue('');
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const onDelete = async (k: string) => {
    setErr('');
    try {
      const next = await updateVaultEntries((cur) => cur.filter((e) => e.key !== k));
      setEntries(next);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const changeAutoLock = async (minutes: number) => {
    setAutoLockMinutes(minutes);
    await setVaultAutoLockMinutes(minutes).catch(() => {});
  };

  const onEdit = (e: VaultEntry) => {
    setErr('');
    setKey(e.key);
    setLabel(e.label);
    setKind(e.kind);
    setOrigins(e.origins.join(', '));
    setValue(e.value);
  };

  const toggleReveal = (k: string) => setRevealed((cur) => new Set(cur.has(k) ? [...cur].filter((x) => x !== k) : [...cur, k]));
  /** Logins have their own section; what is left here are values saved one at a time. */
  const { singles } = groupLogins(entries);

  return (
    <section id="set-vault" data-testid="vault-section">
      <h3>
        {t('비밀값 보관함', 'Secret vault')}
        <Info>
          {t(
            '아이디·비밀번호와 본인정보를 이 컴퓨터에만 암호화해 저장하는 금고입니다. 처음에 정하는 암호가 금고 열쇠이며, 이 암호로 값을 암호화합니다. 저장한 값은 적어 둔 사이트에만 입력되고 AI는 실제 값을 볼 수 없습니다. 설정 백업에도 포함되지 않습니다.',
            'Stores credentials encrypted locally. Secrets are only filled into password fields on their allowed origins and are never revealed to the LLM. Excluded from settings backups.',
          )}
        </Info>
      </h3>

      {!loaded ? null : status !== 'unlocked' ? (
        <div className="card">
          <div className="row tight">
            <input
              type="password"
              data-testid="vault-passphrase"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={
                status === 'empty'
                  ? t(`새 암호 (${MIN_PASSPHRASE_LENGTH}자 이상)`, `New passphrase (${MIN_PASSPHRASE_LENGTH}+ chars)`)
                  : t('보관함 암호 입력', 'Enter vault passphrase')
              }
              onKeyDown={(e) => e.key === 'Enter' && onSetupOrUnlock()}
            />
            <button data-testid="vault-unlock-btn" onClick={onSetupOrUnlock}>
              {status === 'empty' ? t('보관함 만들기', 'Create vault') : t('잠금 해제', 'Unlock')}
            </button>
          </div>
          {status === 'locked' && (
            <div className="row">
              {confirmReset ? (
                <>
                  <small className="muted">{t('저장된 항목이 모두 삭제됩니다.', 'All stored entries will be deleted.')}</small>
                  <button
                    className="danger small-btn"
                    onClick={async () => {
                      await resetVault();
                      setConfirmReset(false);
                      await refresh();
                    }}
                  >
                    {t('초기화 확인', 'Confirm reset')}
                  </button>
                  <button className="ghost small-btn" onClick={() => setConfirmReset(false)}>
                    {t('취소', 'Cancel')}
                  </button>
                </>
              ) : (
                <button className="ghost small-btn" onClick={() => setConfirmReset(true)}>
                  {t('암호를 잊었어요 (초기화)', 'Forgot passphrase (reset)')}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="row">
            <span className="status ok">{t('🔓 잠금 해제됨', '🔓 Unlocked')}</span>
            <span className="spacer" />
            <label className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} title={t('Chrome을 끄거나 확장을 새로고침하면 다시 잠깁니다. 열쇠는 디스크에 저장하지 않습니다.', 'Locks again when Chrome quits or the extension reloads. The key is never written to disk.')}>
              <input
                type="checkbox"
                data-testid="vault-keep-open"
                checked={autoLockMinutes === 0}
                onChange={(e) => changeAutoLock(e.target.checked ? 0 : DEFAULT_AUTO_LOCK_MINUTES)}
              />
              {t('항상 열어두기', 'Keep open')}
            </label>
            {autoLockMinutes !== 0 && (
            <label className="small muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {t('자동 잠금', 'Auto-lock')}
              <select
                data-testid="vault-autolock"
                value={autoLockMinutes}
                onChange={(e) => changeAutoLock(Number(e.target.value))}
              >
                <option value={5}>{t('5분', '5 min')}</option>
                <option value={15}>{t('15분', '15 min')}</option>
                <option value={30}>{t('30분 (기본)', '30 min (default)')}</option>
                <option value={60}>{t('60분', '60 min')}</option>
              </select>
            </label>
            )}
            <button
              className="ghost small-btn"
              data-testid="vault-lock-btn"
              onClick={async () => {
                await lockVault();
                await refresh();
              }}
            >
              {t('잠그기', 'Lock')}
            </button>
          </div>

          <LoginSection entries={entries} onChange={setEntries} />
          <IdentitySection />
          <PersonalSection />

          <h4>
            {t('값 하나만 저장 (고급)', 'Single values (advanced)')}
            <Info>
              {t(
                '인증 코드나 이메일처럼 값 하나를 키 이름으로 저장합니다. 같은 키로 다시 추가하면 덮어씁니다.',
                'Save one value under a key name, such as a code or an email. Adding the same key again replaces it.',
              )}
            </Info>
          </h4>
          {singles.map((e) => (
            <div key={e.key} className="card" data-testid="vault-entry">
              <div className="card-head">
                <b>{e.key}</b>
                <span className="tag">{e.kind}</span>
                <small className="muted">{e.label}</small>
                <span className="spacer" />
                <button className="ghost small-btn" data-testid="vault-reveal" onClick={() => toggleReveal(e.key)}>
                  {revealed.has(e.key) ? t('숨기기', 'Hide') : t('보기', 'Show')}
                </button>
                <button className="ghost small-btn" data-testid="vault-edit" onClick={() => onEdit(e)}>
                  {t('수정', 'Edit')}
                </button>
                <button className="ghost small-btn" onClick={() => onDelete(e.key)} aria-label={t('삭제', 'Delete')}>
                  ×
                </button>
              </div>
              {revealed.has(e.key) && (
                <div className="small" data-testid="vault-entry-value">
                  {e.value}
                </div>
              )}
              <small className="muted">{e.origins.join(', ')}</small>
            </div>
          ))}

          <div className="card">
            <div className="row tight">
              <input data-testid="vault-key" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t('키 (예: naver_pw)', 'Key (e.g. site_pw)')} />
              <select data-testid="vault-kind" value={kind} onChange={(e) => setKind(e.target.value as VaultKind)}>
                <option value="secret">{t('secret (숨김·비번)', 'secret (hidden)')}</option>
                <option value="snippet">{t('snippet (이메일 등)', 'snippet (visible)')}</option>
              </select>
            </div>
            <div className="row tight" style={{ marginTop: 6 }}>
              <input data-testid="vault-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('설명 (예: 네이버 비밀번호)', 'Label (e.g. Site password)')} />
              <input
                data-testid="vault-value"
                type={kind === 'secret' ? 'password' : 'text'}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={
                  kind === 'secret'
                    ? t(`값 (${MIN_SECRET_LENGTH}자 이상)`, `Value (${MIN_SECRET_LENGTH}+ chars)`)
                    : t('값', 'Value')
                }
              />
            </div>
            <div className="row tight" style={{ marginTop: 6 }}>
              <input
                data-testid="vault-origins"
                value={origins}
                onChange={(e) => setOrigins(e.target.value)}
                placeholder={t('허용 출처 (예: https://nid.naver.com)', 'Allowed origins (e.g. https://example.com)')}
              />
              <button data-testid="vault-add-btn" onClick={onAdd}>
                {t('추가', 'Add')}
              </button>
            </div>
          </div>
        </>
      )}
      {loaded && <UserMaskSection />}
      {err && <div className="attach-error">{err}</div>}
    </section>
  );
}
