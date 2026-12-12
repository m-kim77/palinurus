import { useCallback, useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import { IDENTITY_LIMITS, type Identity } from '../../../lib/recon/identity';
import { captureIdentity } from '../../../lib/recon/identity-capture';
import { deleteIdentity, IDENTITY_STORAGE_KEY, listIdentities } from '../../../lib/recon/identity-store';

interface IdentitiesPanelProps {
  target: chrome.tabs.Tab | null;
}

/** The first of B, C, D… not taken yet. */
function nextName(taken: readonly Identity[]): string {
  const used = new Set(taken.map((i) => i.name.toLowerCase()));
  return ['B', 'C', 'D', 'E', 'F', 'G'].find((n) => !used.has(n.toLowerCase())) ?? '';
}

/**
 * Identities for the two-account comparison (resend_request as, compare_access): the user saves
 * the tab's login under a name; the AI only ever sees the names. Kept in session storage only.
 */
export function IdentitiesPanel({ target }: IdentitiesPanelProps) {
  const [list, setList] = useState<Identity[]>([]);
  const [name, setName] = useState('B');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const all = await listIdentities().catch(() => []);
    setList(all);
    return all;
  }, []);

  useEffect(() => {
    void reload().then((all) => setName(nextName(all)));
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && IDENTITY_STORAGE_KEY in changes) void reload();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [reload]);

  const save = async () => {
    if (!target?.id || !target.url) return;
    setBusy(true);
    const error = await captureIdentity(target.id, target.url, name);
    setBusy(false);
    setNote(error ?? t(`신원 ${name.trim()}을(를) 저장했습니다. AI에게는 이름만 보입니다.`, `Saved identity ${name.trim()}. The AI only sees its name.`));
    if (!error) setName(nextName(await reload()));
  };

  const full = list.length >= IDENTITY_LIMITS.max;
  return (
    <div className="identities" data-testid="identities">
      <p className="small muted">
        {t(
          '다른 계정으로 로그인한 탭에서 저장하면 AI가 resend_request의 as와 compare_access로 그 계정의 권한을 비교할 수 있습니다. 쿠키와 Authorization 헤더는 브라우저를 닫으면 사라지는 세션 저장소에만 두고, 백업에 들어가지 않으며, AI에게는 이름만 보입니다.',
          'Save the login of a tab signed in as another account, and the AI can compare that account\'s access with resend_request as and compare_access. The cookies and Authorization header are kept in session storage only (gone when the browser closes), never in a backup, and the AI only sees the name.',
        )}
      </p>
      <div className="row">
        <input value={name} maxLength={IDENTITY_LIMITS.nameMax} onChange={(e) => setName(e.target.value)} aria-label={t('신원 이름', 'Identity name')} data-testid="identity-name" />
        <button onClick={() => void save()} disabled={busy || full || !name.trim() || !target?.url} data-testid="identity-save">
          {t(`이 탭의 로그인을 신원 ${name.trim() || '…'}(으)로 저장`, `Save this tab's login as identity ${name.trim() || '…'}`)}
        </button>
      </div>
      {full && <p className="small muted">{t(`신원은 ${IDENTITY_LIMITS.max}개까지입니다.`, `At most ${IDENTITY_LIMITS.max} identities.`)}</p>}
      {note && (
        <p className="small" data-testid="identity-note">
          {note}
        </p>
      )}
      {list.map((i) => (
        <div className="row small" key={i.name} data-testid="identity-row">
          <span className="grow ell">
            <b>{i.name}</b> · {i.site} · {new Date(i.capturedAt).toLocaleString()} · {t(`쿠키 ${i.cookies.length}개`, `${i.cookies.length} cookies`)}
            {i.authorization ? ' · Authorization' : ''}
          </span>
          <button className="link" onClick={() => void deleteIdentity(i.name).then(reload)} data-testid="identity-delete">
            {t('삭제', 'Delete')}
          </button>
        </div>
      ))}
    </div>
  );
}
