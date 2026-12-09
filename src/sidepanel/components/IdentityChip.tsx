import { useEffect, useState } from 'react';
import { BrowserController } from '../../lib/browser/actions';
import { adapterOrigins } from '../../lib/identity/adapters';
import { findIdentityForm, runIdentityFill } from '../../lib/identity/fill';
import { defaultProfile, profilesForOrigin, type IdentityProfile } from '../../lib/identity/profile';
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
  // The viewed tab first: with two forms open, the chip stays on the one in front of the user.
  return [...new Set([...(viewingId != null ? [viewingId] : []), ...onSite])];
}

async function findForm(viewingId: number | undefined): Promise<FoundForm | null> {
  for (const tabId of await candidateTabs(viewingId)) {
    const form = await findIdentityForm(new BrowserController(tabId)).catch(() => undefined);
    if (form) return { tabId, title: form.adapter.title, origin: form.probe.origin };
  }
  return null;
}

/** The fill's own reasons are written for the model, in English: the user gets a sentence around them. */
const failed = (why: string) => t(`입력하지 못했습니다. 창을 다시 확인해 주세요. (${why})`, `Could not fill the form. (${why})`);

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

  useEffect(() => {
    // Per effect, not a shared ref: a check started for the previous tab must not set this one's form.
    let cancelled = false;
    const check = async () => {
      const found = await findForm(viewingId);
      if (!cancelled) setForm((cur) => (cur?.tabId === found?.tabId && cur?.origin === found?.origin ? cur : found));
    };
    void check();
    // Verification windows open at any time, render late, and go away without the address changing.
    const timer = setInterval(() => void check(), RECHECK_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [viewingId]);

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
      const which = out.profileLabel ?? '';
      setNote(out.ok ? t(`"${which}" 프로필로 입력했습니다. 약관 동의와 인증 요청은 직접 눌러 주세요.`, `Filled from "${which}". Tick the consents and send the request yourself.`) : failed(out.message));
    } catch (e) {
      setNote(failed((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const onClick = async () => {
    setNote('');
    setNeedsSettings(false);
    setBusy(true);
    const profiles = await loadIdentityProfiles(Date.now(), { touch: true }).catch(() => null);
    setBusy(false);
    if (!profiles) {
      setNote(t('보관함이 잠겨 있습니다. 설정에서 잠금을 해제하세요.', 'The vault is locked. Unlock it in Settings.'));
      setNeedsSettings(true);
      return;
    }
    const fitting = profilesForOrigin(profiles, form.origin);
    if (!fitting.length) {
      setNote(t(`${form.origin}에 쓸 본인정보 프로필이 없습니다. 설정 → 보관함에서 프로필을 추가하거나, 프로필의 수정에서 허용 사이트에 이 주소를 넣으세요.`, `No identity profile for ${form.origin}. In Settings → Vault, add one or add this site to a profile's allowed sites.`));
      setNeedsSettings(true);
      return;
    }
    const usual = fitting.length === 1 ? fitting[0] : defaultProfile(fitting);
    if (!usual) return setChoices(fitting);
    await fill(usual.id);
    // The default went in without asking: the others stay one click away.
    setChoices(fitting.filter((p) => p.id !== usual.id));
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
