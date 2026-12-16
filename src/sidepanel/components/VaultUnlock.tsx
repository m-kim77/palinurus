import { useState } from 'react';
import { t } from '../../lib/i18n';
import { setupVault, unlockVault } from '../../lib/vault/store';
import type { UnlockPending } from '../identity-ask';

interface VaultUnlockFormProps {
  testPrefix: string;
  setup?: boolean;
  onUnlocked: () => void;
  onCancel?: () => void;
}

/** The vault password, typed where it is needed. It goes to the vault only: nothing here reaches a model. */
export function VaultUnlockForm({ testPrefix, onUnlocked, onCancel, setup }: VaultUnlockFormProps) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      if (setup) await setupVault(password);
      else await unlockVault(password);
      setPassword('');
      onUnlocked();
    } catch (e) {
      setError((e as Error).message === 'Incorrect passphrase.' ? t('암호가 맞지 않습니다. 다시 입력하세요.', 'Wrong password. Try again.') : t(`열지 못했습니다: ${(e as Error).message}`, `Could not open it: ${(e as Error).message}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vault-unlock" data-testid={`${testPrefix}-form`}>
      <div className="row tight">
        <input
          type="password"
          autoFocus
          autoComplete={setup ? 'new-password' : 'current-password'}
          data-testid={`${testPrefix}-password`}
          value={password}
          placeholder={t('보관함 암호', 'Vault password')}
          onChange={(e) => setPassword(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
            if (e.key === 'Escape' && !busy) onCancel?.();
          }}
        />
        <button data-testid={`${testPrefix}-submit`} disabled={!password || busy} onClick={() => void submit()}>
          {busy ? t('여는 중…', 'Opening…') : setup ? t('만들기', 'Create') : t('열기', 'Open')}
        </button>
        {onCancel && (
          <button className="ghost" data-testid={`${testPrefix}-cancel`} disabled={busy} onClick={onCancel}>
            {t('취소', 'Cancel')}
          </button>
        )}
      </div>
      {error && (
        <small className="warn" role="alert" data-testid={`${testPrefix}-error`}>
          {error}
        </small>
      )}
    </div>
  );
}

/** Shown when the AI went to fill identity details or a saved login and found the vault locked. */
export function VaultUnlockCard({ pending, testPrefix }: { pending: UnlockPending; testPrefix: string }) {
  const who = pending.client ?? 'AI';
  const where = pending.site ? ` (${pending.site})` : '';
  return (
    <div className="confirm-bar identity-confirm" data-testid={`${testPrefix}-bar`} role="alertdialog">
      <div className="identity-confirm-body">
        <div>
          {pending.why === 'setup'
            ? t('개인 정보를 저장할 보관함의 새 암호를 정하세요 (8자 이상).', 'Choose a new vault password to save these details (8+ characters).')
            : pending.why === 'personal'
            ? t(`${who}의 개인 정보 요청${where}을 계속하려면 보관함을 여세요.`, `Unlock the vault to continue ${who}’s personal information request${where}.`)
            : pending.why === 'login'
            ? t(`${who}가 이 사이트${where}에 저장된 로그인을 쓰려는데 보관함이 잠겨 있습니다. 암호를 넣으면 바로 이어서 진행합니다.`, `${who} wants to use a saved login on this site${where}, but the vault is locked. Enter its password to go on.`)
            : t(`${who}가 본인정보를 입력하려는데 보관함이 잠겨 있습니다. 암호를 넣으면 바로 이어서 진행합니다.`, `${who} wants to fill your identity details, but the vault is locked. Enter its password to go on.`)}
        </div>
        <small className="muted">{t('암호는 보관함을 여는 데만 쓰이고 AI에게는 보이지 않습니다.', 'The password only opens the vault; the AI never sees it.')}</small>
      </div>
      <VaultUnlockForm setup={pending.why === 'setup'} testPrefix={testPrefix} onUnlocked={() => pending.answer(true)} onCancel={() => pending.answer(false)} />
    </div>
  );
}
