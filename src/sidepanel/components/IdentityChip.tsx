import { useEffect, useState } from 'react';
import { BrowserController } from '../../lib/browser/actions';
import { bringTabToFront } from '../../lib/browser/focus';
import { adaptersForConfirmedSite, adaptersForOrigin } from '../../lib/identity/adapters';
import { defaultIdentityDeps, findIdentityForm, runIdentityFill } from '../../lib/identity/fill';
import { defaultProfile, type IdentityProfile } from '../../lib/identity/profile';
import { loadIdentityProfiles } from '../../lib/identity/store';
import { t } from '../../lib/i18n';
import { getVaultStatus } from '../../lib/vault/store';
import { VaultUnlockForm } from './VaultUnlock';

interface FoundForm {
  tabId: number;
  title: string;
  origin: string;
  /** Not a government site: the form looks right, but only the user can say the site is. */
  unverified: boolean;
  /** In a tab other than the one in front of the user (a verification popup, or a tab left open). */
  elsewhere: boolean;
}

const RECHECK_MS = 2000;

/**
 * The tabs worth probing: the one being viewed (a form can sit in a frame of any page), and any
 * tab on a verification site, wherever it is. Verification windows open as separate popups, which
 * have no side panel of their own.
 */
async function candidateTabs(viewingId: number | undefined): Promise<number[]> {
  const all = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  const onSite = all.filter((tab) => tab.id != null && tab.url && adaptersForOrigin(tab.url).length > 0).map((tab) => tab.id as number);
  // The viewed tab first: with two forms open, the chip stays on the one in front of the user.
  return [...new Set([...(viewingId != null ? [viewingId] : []), ...onSite])];
}

async function findForm(viewingId: number | undefined): Promise<FoundForm | null> {
  for (const tabId of await candidateTabs(viewingId)) {
    const form = await findIdentityForm(new BrowserController(tabId)).catch(() => undefined);
    if (form) return { tabId, title: form.adapter.title, origin: form.probe.origin, unverified: false, elsewhere: tabId !== viewingId };
  }
  return viewingId == null ? null : findUnverifiedForm(viewingId);
}

/**
 * The same form on a site that is not a government one (public bodies and some companies use it
 * too). Looked for only in the tab in front of the user, and only in the page itself, not in a
 * frame of another site: the address shown to the user must be the one that receives the values.
 */
async function findUnverifiedForm(tabId: number): Promise<FoundForm | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const adapters = adaptersForConfirmedSite(tab?.url ?? '');
  if (!adapters.length) return null;
  const form = await findIdentityForm(new BrowserController(tabId), adapters).catch(() => undefined);
  if (!form || form.probe.embeddedIn) return null;
  return { tabId, title: form.adapter.title, origin: form.probe.origin, unverified: true, elsewhere: false };
}

/** The fill's own reasons are written for the model, in English: the user gets a sentence around them. */
const failed = (why: string) => t(`입력하지 못했습니다. 창을 다시 확인해 주세요. (${why})`, `Could not fill the form. (${why})`);

interface IdentityChipProps {
  /** The tab the panel acts on: the one the user picked, else the one they are viewing. */
  viewing: chrome.tabs.Tab | null;
  openSettings: (section?: string) => void;
  /** The chip's conversation tab is hidden: nothing is polled until it is shown again. */
  paused?: boolean;
}

/**
 * "Fill my details" for a verification form that is open now, without any model involved.
 * It fills the fields only: consents and the request button stay with the user.
 */
export function IdentityChip({ viewing, openSettings, paused = false }: IdentityChipProps) {
  const [form, setForm] = useState<FoundForm | null>(null);
  const [choices, setChoices] = useState<IdentityProfile[] | null>(null);
  const [note, setNote] = useState('');
  const [needsSettings, setNeedsSettings] = useState(false);
  /** The vault is locked: its password is asked for right here, not in Settings. */
  const [needsUnlock, setNeedsUnlock] = useState(false);
  const [busy, setBusy] = useState(false);
  /** An unverified site: the user has seen the warning and said to go on, for this form only. */
  const [confirming, setConfirming] = useState(false);
  const viewingId = viewing?.id;

  useEffect(() => {
    if (paused) {
      // What was found is old by the time the chip is shown again.
      setForm(null);
      return;
    }
    // Per effect, not a shared ref: a check started for the previous tab must not set this one's form.
    let cancelled = false;
    const check = async () => {
      const found = await findForm(viewingId);
      // Same form, same answer: the state stays (and the note with it). Whether it is in another tab is
      // part of the answer: the tab the panel acts on may only be known after the first check.
      const same = (cur: FoundForm | null) => cur?.tabId === found?.tabId && cur?.origin === found?.origin && cur?.elsewhere === found?.elsewhere && cur?.unverified === found?.unverified;
      if (!cancelled) setForm((cur) => (same(cur) ? cur : found));
    };
    void check();
    // Verification windows open at any time, render late, and go away without the address changing.
    const timer = setInterval(() => void check(), RECHECK_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [viewingId, paused]);

  useEffect(() => {
    setChoices(null);
    setNote('');
    setNeedsSettings(false);
    setNeedsUnlock(false);
    setConfirming(false);
  }, [form?.tabId, form?.origin]);

  if (!form) return null;

  const fill = async (profileId: string) => {
    setBusy(true);
    setChoices(null);
    try {
      // Only the tab and the exact address the button showed: a tab that moved to another site since is not filled.
      const deps = { ...defaultIdentityDeps, adapters: adaptersForConfirmedSite(form.origin) };
      const out = await runIdentityFill({ browser: new BrowserController(form.tabId), mode: 'manual', profileId }, deps);
      const which = out.profileLabel ?? '';
      // A verification popup behind the browser comes forward, filled, for the user to go on.
      if (out.ok && form.elsewhere) await bringTabToFront(form.tabId);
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
    setNeedsUnlock(false);
    setBusy(true);
    const profiles = await loadIdentityProfiles(Date.now(), { touch: true }).catch(() => null);
    const status = profiles ? 'unlocked' : await getVaultStatus().catch(() => 'empty' as const);
    setBusy(false);
    if (status === 'locked') return setNeedsUnlock(true);
    // Past the address check: the user has said this site is the right one.
    setConfirming(false);
    if (!profiles) {
      setNote(t('아직 보관함이 없습니다. 설정 → 보관함에서 만들고 본인정보를 추가하세요.', 'There is no vault yet. Create one and add your details in Settings → Vault.'));
      setNeedsSettings(true);
      return;
    }
    const fitting = profiles;
    if (!fitting.length) {
      setNote(t('저장된 본인정보 프로필이 없습니다. 설정 → 보관함에서 추가하세요.', 'No identity profile is stored. Add one in Settings → Vault.'));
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
      {form.unverified && !confirming && (
        <button className="ghost" data-testid="identity-chip-unverified" disabled={busy} onClick={() => setConfirming(true)}>
          {t(`${form.title} 창에 본인정보 채우기 (확인 필요)`, `Fill my details into the ${form.title} form (check first)`)}
        </button>
      )}
      {form.unverified && confirming && (
        <span data-testid="identity-chip-warning" style={{ flexBasis: '100%' }}>
          {t('정부 사이트가 아닙니다. 주소를 확인하세요: ', 'This is not a government site. Check the address: ')}
          <b>{form.origin}</b>
          {t(' — 이름·생년월일·휴대폰 번호가 이 사이트로 들어갑니다.', ' — your name, birth date and phone number go to this site.')}
        </span>
      )}
      {(!form.unverified || confirming) && (
        <button data-testid="identity-chip-fill" disabled={busy} onClick={onClick}>
          {form.unverified ? t('이 주소가 맞습니다, 채우기', 'The address is right, fill') : t(`${form.title} 창에 본인정보 채우기`, `Fill my details into the ${form.title} form`)}
        </button>
      )}
      {!form.unverified && (
        <small className="muted" data-testid="identity-chip-site">
          {form.origin.replace(/^https:\/\//, '')}
          {form.elsewhere ? t(' · 다른 탭에 열려 있음', ' · open in another tab') : ''}
        </small>
      )}
      {form.elsewhere && (
        <button className="link small" data-testid="identity-chip-show" onClick={() => void bringTabToFront(form.tabId)}>
          {t('창 보기', 'Show it')}
        </button>
      )}
      {form.unverified && confirming && (
        <button className="ghost" data-testid="identity-chip-cancel" disabled={busy} onClick={() => setConfirming(false)}>
          {t('취소', 'Cancel')}
        </button>
      )}
      {needsUnlock && (
        <>
          <small className="muted" data-testid="identity-chip-locked" style={{ flexBasis: '100%' }}>
            {t('보관함이 잠겨 있습니다. 암호를 넣으면 바로 채웁니다.', 'The vault is locked. Enter its password and the form is filled right away.')}
          </small>
          <VaultUnlockForm testPrefix="identity-chip-unlock" onUnlocked={() => void onClick()} onCancel={() => setNeedsUnlock(false)} />
        </>
      )}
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
