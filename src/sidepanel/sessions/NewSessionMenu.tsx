import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { t } from '../../lib/i18n';
import type { AccountCli } from '../../lib/accounts';
import type { NewSessionCandidates } from './newSessionCandidates';
import './sessions.css';

export interface NewSessionMenuProps {
  candidates: NewSessionCandidates;
  onPickModel: (providerId: string) => void;
  onPickCli: (cli: AccountCli, accountId: string) => void;
  /** Adds a "모델 연결하기" row under the models. */
  onOpenModelSettings?: () => void;
  /** Leaves out the models: this menu opens where only terminals can be added. */
  hideModels?: boolean;
  /** Escape, or Tab (which leaves the menu). */
  onClose?: () => void;
}

const CONNECT_KEY = 'connect';
const modelKey = (id: string) => `model:${id}`;
const accountKey = (id: string) => `account:${id}`;

/**
 * The ＋ menu: connected models first, then terminals grouped by CLI with their accounts.
 * Every section is a labelled group; one item at a time takes Tab focus and the arrow keys move between items.
 */
export function NewSessionMenu({ candidates, onPickModel, onPickCli, onOpenModelSettings, hideModels, onClose }: NewSessionMenuProps) {
  const root = useRef<HTMLDivElement>(null);
  const uid = useId();
  const { models, clis } = candidates;
  const keys = [
    ...(hideModels ? [] : models.map((m) => modelKey(m.providerId))),
    ...(onOpenModelSettings && !hideModels ? [CONNECT_KEY] : []),
    ...clis.flatMap((g) => g.accounts.map((a) => accountKey(a.accountId))),
  ];
  const [focused, setFocused] = useState<string | undefined>();
  const stop = focused !== undefined && keys.includes(focused) ? focused : keys[0];
  const tab = (key: string) => (key === stop ? 0 : -1);

  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose?.();
      return;
    }
    if (e.key === 'Tab') {
      onClose?.();
      return;
    }
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (e.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % items.length;
    else if (e.key === 'ArrowUp') next = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else return;
    e.preventDefault();
    items[next]?.focus();
  };

  const modelsId = `${uid}-models`;
  const terminalsId = `${uid}-terminals`;

  return (
    <div className="ss-menu" role="menu" aria-label={t('새 세션', 'New session')} ref={root} onKeyDown={onKeyDown} data-testid="new-session-menu">
      {!hideModels && <div role="group" aria-labelledby={modelsId}>
        <h4 id={modelsId}>{t('연결한 모델', 'Connected models')}</h4>
        {models.map((m) => (
          <button
            key={m.providerId}
            type="button"
            role="menuitem"
            className="ss-item"
            tabIndex={tab(modelKey(m.providerId))}
            data-testid={`new-model-${m.providerId}`}
            onFocus={() => setFocused(modelKey(m.providerId))}
            onClick={() => onPickModel(m.providerId)}
          >
            <span className="ss-grow">{m.name}</span>
            <span className="ss-sub">{m.model}</span>
          </button>
        ))}
        {onOpenModelSettings && (
          <button type="button" role="menuitem" className="ss-item" tabIndex={tab(CONNECT_KEY)} data-testid="new-model-connect" onFocus={() => setFocused(CONNECT_KEY)} onClick={onOpenModelSettings}>
            <span className="ss-grow">{t('모델 연결하기', 'Connect a model')}</span>
          </button>
        )}
        {models.length === 0 && !onOpenModelSettings && <p className="ss-note">{t('연결한 모델이 없습니다.', 'No model is connected.')}</p>}
      </div>}
      {clis.length > 0 && (
        <>
          {!hideModels && <div className="ss-sep" role="separator" />}
          <div role="group" aria-labelledby={terminalsId}>
            <h4 id={terminalsId}>{t('새 터미널', 'New terminal')}</h4>
            {clis.map((group) => {
              return (
                <div key={group.cli} role="group" aria-label={group.label} data-testid={`new-cli-${group.cli}`}>
                  {group.accounts.length > 1 && (
                    <div className="ss-group" aria-hidden="true">
                      {group.label}
                    </div>
                  )}
                  {group.accounts.map((a, n) => {
                    const reasonId = `${uid}-reason-${group.cli}-${n}`;
                    return (
                      <button
                        key={a.accountId}
                        type="button"
                        role="menuitem"
                        className="ss-item"
                        tabIndex={tab(accountKey(a.accountId))}
                        aria-disabled={a.disabled || undefined}
                        aria-describedby={a.disabled && a.reason ? reasonId : undefined}
                        data-testid={`new-cli-${a.accountId}`}
                        onFocus={() => setFocused(accountKey(a.accountId))}
                        onClick={() => {
                          if (!a.disabled) onPickCli(a.cli, a.accountId);
                        }}
                      >
                        <span className="ss-grow">{a.name}</span>
                        {a.detail && <span className="ss-sub">{a.detail}</span>}
                        {a.disabled && a.reason && (
                          <small className="ss-reason" id={reasonId} aria-hidden="true">
                            {a.reason}
                          </small>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
