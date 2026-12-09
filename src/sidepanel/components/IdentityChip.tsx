import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserController } from '../../lib/browser/actions';
import { adapterOrigins } from '../../lib/identity/adapters';
import { findIdentityForm, runIdentityFill } from '../../lib/identity/fill';
import { profilesForOrigin, type IdentityProfile } from '../../lib/identity/profile';
import { loadIdentityProfiles } from '../../lib/identity/store';
import { t } from '../../lib/i18n';
import { normalizeOrigin } from '../../lib/vault/store';

interface FoundForm {
  tabId: number;
  title: string;
  origin: string;
}

const RECHECK_MS = 2000;

/**
 * The tabs worth probing: the one being viewed (a form can sit in a frame of any page), and any
 * tab on a verification site, wherever it is. Verification windows open as separate popups, which
 * have no side panel of their own.
 */
async function candidateTabs(viewingId: number | undefined): Promise<number[]> {
  const sites = new Set(adapterOrigins());
  const all = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  const onSite = all.filter((tab) => tab.id != null && tab.url && sites.has(normalizeOrigin(tab.url))).map((tab) => tab.id as number);
  return [...new Set([...onSite, ...(viewingId != null ? [viewingId] : [])])];
}

/** `viewingId` undefined = look only at tabs on a verification site (cheap enough to repeat). */
async function findForm(viewingId: number | undefined): Promise<FoundForm | null> {
  for (const tabId of await candidateTabs(viewingId)) {
    const form = await findIdentityForm(new BrowserController(tabId)).catch(() => undefined);
    if (form) return { tabId, title: form.adapter.title, origin: form.probe.origin };
  }
  return null;
}

interface IdentityChipProps {
  /** The tab the panel acts on: the one the user picked, else the one they are viewing. */
  viewing: chrome.tabs.Tab | null;
  openSettings: (section?: string) => void;
}

/**
 * "Fill my details" for a verification form that is open now, without any model involved.
 * It fills the fields only: consents and the request button stay with the user.
 */
export function IdentityChip({ viewing, openSettings }: IdentityChipProps) {
  const [form, setForm] = useState<FoundForm | null>(null);
  const [choices, setChoices] = useState<IdentityProfile[] | null>(null);
  const [note, setNote] = useState('');
  const [needsSettings, setNeedsSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const viewingId = viewing?.id;
  const viewingUrl = viewing?.url;
  const alive = useRef(true);

  const check = useCallback(
    async (withViewing: boolean) => {
      const found = await findForm(withViewing ? viewingId : undefined);
      if (!alive.current) return;
      setForm((cur) => {
        // The repeating check does not look at the viewed tab: it must not drop a form found there.
        if (!found && !withViewing && cur?.tabId === viewingId) return cur;
        return cur?.tabId === found?.tabId && cur?.origin === found?.origin ? cur : found;
      });
    },
    [viewingId],
  );

  useEffect(() => {
    alive.current = true;
    // Every frame of the viewed page is probed once per page, and once more after it has had time to render.
    void check(true);
    const again = setTimeout(() => void check(true), RECHECK_MS);
    // Verification windows open at any time and render late: those tabs alone are rechecked.
    const timer = setInterval(() => void check(false), RECHECK_MS);
    return () => {
      alive.current = false;
      clearTimeout(again);
      clearInterval(timer);
    };
  }, [check, viewingUrl]);

  useEffect(() => {
    setChoices(null);
    setNote('');
    setNeedsSettings(false);
  }, [form?.tabId, form?.origin]);

  if (!form) return null;

  const fill = async (profileId: string) => {
    setBusy(true);
    setChoices(null);
    try {
      const out = await runIdentityFill({ browser: new BrowserController(form.tabId), mode: 'manual', profileId });
      setNote(out.ok ? t('입력했습니다. 약관 동의와 인증 요청은 직접 눌러 주세요.', 'Filled. Tick the consents and send the request yourself.') : out.message);
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onClick = async () => {
    setNote('');
    setNeedsSettings(false);
    const profiles = await loadIdentityProfiles(Date.now(), { touch: true }).catch(() => null);
    if (!profiles) {
      setNote(t('보관함이 잠겨 있습니다. 설정에서 잠금을 해제하세요.', 'The vault is locked. Unlock it in Settings.'));
      setNeedsSettings(true);
      return;
    }
    const fitting = profilesForOrigin(profiles, form.origin);
    if (!fitting.length) {
      setNote(t('이 사이트에 쓸 본인정보 프로필이 없습니다. 설정 → 보관함에서 추가하세요.', 'No identity profile for this site. Add one in Settings → Vault.'));
      setNeedsSettings(true);
      return;
    }
    if (fitting.length === 1) await fill(fitting[0].id);
    else setChoices(fitting);
  };

  return (
    <div className="identity-chip" data-testid="identity-chip">
      <button data-testid="identity-chip-fill" disabled={busy} onClick={onClick}>
        {t(`${form.title} 창에 본인정보 채우기`, `Fill my details into the ${form.title} form`)}
      </button>
      {choices?.map((p) => (
        <button key={p.id} className="ghost" data-testid="identity-chip-profile" disabled={busy} onClick={() => fill(p.id)}>
          {p.label}
        </button>
      ))}
      {note && (
        <small className="muted" data-testid="identity-chip-note">
          {note}{' '}
          {needsSettings && (
            <button className="ghost small-btn" onClick={() => openSettings('vault')}>
              {t('설정 열기', 'Open settings')}
            </button>
          )}
        </small>
      )}
    </div>
  );
}
