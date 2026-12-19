import { t } from '../../lib/i18n';
import type { AccountCli, StartChoice, StartWith } from '../../lib/accounts';
import type { NewSessionCandidates } from './newSessionCandidates';
import { NewSessionMenu } from './NewSessionMenu';
import './sessions.css';

export interface FirstStartProps {
  candidates: NewSessionCandidates;
  /** Where "시작할 AI" points (the setting, or the last direct connection for people who have not chosen). */
  choice: StartChoice;
  onPickModel: (providerId: string) => void;
  onPickCli: (cli: AccountCli, accountId: string) => void;
  onOpenModelSettings?: () => void;
  /** Opens Settings → 시작할 AI. */
  onOpenStartSetting?: () => void;
}

/** The name the user knows a start target by ("Ollama", "Codex · codex2"), or undefined when it is not on offer. */
export function startTargetLabel(target: StartWith, c: NewSessionCandidates): string | undefined {
  if (target.kind === 'connection') return c.models.find((m) => m.providerId === target.id)?.name;
  for (const g of c.clis) {
    const a = g.accounts.find((x) => x.accountId === target.id);
    if (a) return a.name === g.label ? g.label : `${g.label} · ${a.name}`;
  }
  return undefined;
}

/**
 * The first screen of an empty panel (session-screen §6): the AI to start with, or a choice of all. Nothing runs until the user picks:
 * a CLI only opens its start form, and no conversation tab exists until a model is picked.
 */
export function FirstStart({ candidates, choice, onPickModel, onPickCli, onOpenModelSettings, onOpenStartSetting }: FirstStartProps) {
  const target = choice.state === 'ready' ? choice.target : choice.state === 'none' ? choice.suggest : undefined;
  const label = target && startTargetLabel(target, candidates);
  const start = (w: StartWith) => {
    if (w.kind === 'connection') return onPickModel(w.id);
    const account = candidates.clis.flatMap((g) => g.accounts).find((a) => a.accountId === w.id);
    if (account && !account.disabled) onPickCli(account.cli, account.accountId);
  };
  return (
    <div className="ss-first" data-testid="first-start">
      <h3>{t('어떤 AI로 시작할까요?', 'What do you want to start with?')}</h3>
      <p className="ss-first-hint">{t('설정에서 언제든 바꿀 수 있습니다.', 'You can change this anytime in Settings.')}</p>
      {choice.state === 'missing' && (
        <p className="ss-first-warn" role="status" data-testid="first-start-missing">
          {t('시작할 AI로 고른 것을 지금 쓸 수 없습니다(삭제·꺼짐·미설치). 다시 골라 주세요.', 'The AI chosen to start with is not available now (removed, off, or not installed). Choose again.')}
        </p>
      )}
      {target && label && (
        <button type="button" className="ss-first-go" data-testid="first-start-go" onClick={() => start(target)}>
          {choice.state === 'ready' ? t(`${label}로 시작`, `Start with ${label}`) : t(`마지막으로 쓴 ${label}로 시작`, `Start with ${label}, used last`)}
        </button>
      )}
      <NewSessionMenu first candidates={candidates} onPickModel={onPickModel} onPickCli={onPickCli} onOpenModelSettings={onOpenModelSettings} />
      {onOpenStartSetting && (
        <button type="button" className="ghost small-btn" data-testid="first-start-setting" onClick={onOpenStartSetting}>
          {t('시작할 AI 설정', 'Set the AI to start with')}
        </button>
      )}
    </div>
  );
}
