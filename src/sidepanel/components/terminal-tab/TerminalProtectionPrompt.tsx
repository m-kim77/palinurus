import { t } from '../../../lib/i18n';
import { confirmLabel, ProtectionLine } from '../../sessions/ProtectionLine';
import type { ProtectionPrompt } from '../../terminal-protection';
import type { ProtectionFlow } from './useProtectionFlow';

interface Props {
  prompt: ProtectionPrompt;
  flow: ProtectionFlow;
  /** The CLI the refused start was for. */
  cliName: string;
  starting: boolean;
}

/** The refused start's status, the choice to start anyway or not, and the folders to pick again. */
export function TerminalProtectionPrompt({ prompt, flow, cliName, starting }: Props) {
  const { staleNow, staleLeft, repicked, repickError, repickFolder, startAgain, confirmProtection, declineProtection } = flow;
  return (
    <div className="ss-protect-ask" data-testid="protection-prompt" data-kind={prompt.kind} role="alertdialog" aria-label={t('폴더 보호', 'Folder protection')}>
      <ProtectionLine status={prompt.status} cliName={cliName} testId="protection-prompt-status" />
      <p className="hint small">
        {prompt.kind === 'unprotected'
          ? t('보호를 적용하지 못해 CLI를 시작하지 않았습니다. 보호 없이 시작하는 선택은 이번 한 번만 적용되고 기억하지 않습니다.', 'Protection could not be applied, so the CLI was not started. Starting without it counts for this start only and is never remembered.')
          : t('일부만 보호됩니다. 시작하는 선택은 이번 한 번만 적용되고 기억하지 않습니다.', 'Protection is partial. Starting counts for this start only and is never remembered.')}
      </p>
      {staleNow.length > 0 && (
        <div className="ss-stale" data-testid="protection-repick">
          <p className="hint small">{t('아래 폴더가 저장된 위치에 없습니다. 폴더를 다시 골라야 시작할 수 있습니다.', 'These folders are no longer where they were saved. Pick them again to start.')}</p>
          {staleNow.map((f) => (
            <div className="row tight" key={f.id}>
              <span className="grow ell">{f.name}</span>
              {repicked.has(f.id)
                ? <span className="small" data-testid={`protection-repicked-${f.id}`}>{t('다시 골랐습니다', 'Picked again')}</span>
                : <button type="button" className="ghost small-btn" data-testid={`protection-repick-${f.id}`} onClick={() => void repickFolder(f.id)}>{t('다시 고르기', 'Pick again')}</button>}
            </div>
          ))}
          {repickError && <p className="hint small" role="alert" data-testid="protection-repick-error">{repickError}</p>}
          {staleLeft.length === 0 && (
            <button type="button" className="small-btn" data-testid="protection-start-again" disabled={starting} onClick={startAgain}>
              {t('다시 고른 폴더의 권한 정하기', 'Choose rights for the folders picked again')}
            </button>
          )}
        </div>
      )}
      <div className="row tight">
        <button type="button" className="danger small-btn" data-testid="protection-confirm" disabled={starting} onClick={confirmProtection}>
          {confirmLabel(prompt.kind)}
        </button>
        <button type="button" className="ghost small-btn" data-testid="protection-cancel" onClick={declineProtection}>
          {t('시작하지 않기', 'Do not start')}
        </button>
      </div>
    </div>
  );
}
