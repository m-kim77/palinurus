import { t } from '../../../lib/i18n';
import { normalizeStartWith, startChoice, type StartWith } from '../../../lib/accounts';
import type { Settings } from '../../../lib/settings';
import { candidatesFor } from '../../sessions/candidates-input';
import { startTargetLabel } from '../../sessions/FirstStart';
import type { TerminalController } from '../../terminal-hook';

interface Props {
  settings: Settings;
  save: (s: Settings) => Promise<void>;
  terminal?: Pick<TerminalController, 'connectionState' | 'hello' | 'sessions'>;
}

const NONE = '';
const encode = (w: StartWith) => `${w.kind}|${w.id}`;
const decode = (value: string): StartWith | undefined => {
  const at = value.indexOf('|');
  return at < 0 ? undefined : normalizeStartWith({ kind: value.slice(0, at), id: value.slice(at + 1) });
};

/**
 * 시작할 AI (session-screen §6): what a new empty panel opens with. Only the id is kept; opened sessions are not touched.
 * A chosen target that is gone (removed, terminal off, CLI not installed) stays shown as unavailable and is never replaced by another.
 */
export function StartWithField({ settings, save, terminal }: Props) {
  const candidates = candidatesFor(settings, terminal ?? { connectionState: 'disconnected', hello: undefined, sessions: [] });
  const choice = startChoice({
    startWith: settings.startWith,
    accounts: candidates.clis.flatMap((g) => g.accounts.map((a) => ({ id: a.accountId }))),
    providerIds: candidates.models.map((m) => m.providerId),
  });
  const missing = choice.state === 'missing' ? choice.target : undefined;
  const value = settings.startWith ? encode(settings.startWith) : NONE;
  return (
    <label className="field">
      <span>{t('시작할 AI', 'AI to start with')}</span>
      <select
        data-testid="start-with"
        value={value}
        onChange={(e) => {
          const next = decode(e.target.value);
          void save({ ...settings, startWith: next });
        }}
      >
        <option value={NONE}>{t('고르지 않음 (열 때마다 고르기)', 'None (choose each time)')}</option>
        {candidates.models.length > 0 && (
          <optgroup label={t('연결한 모델', 'Connected models')}>
            {candidates.models.map((m) => (
              <option key={m.providerId} value={encode({ kind: 'connection', id: m.providerId })}>
                {startTargetLabel({ kind: 'connection', id: m.providerId }, candidates)}
              </option>
            ))}
          </optgroup>
        )}
        {candidates.clis.map((g) => (
          <optgroup key={g.cli} label={g.label}>
            {g.accounts.map((a) => (
              <option key={a.accountId} value={encode({ kind: 'account', id: a.accountId })}>
                {startTargetLabel({ kind: 'account', id: a.accountId }, candidates)}
              </option>
            ))}
          </optgroup>
        ))}
        {missing && <option value={encode(missing)}>{t('고른 항목을 쓸 수 없음', 'The chosen one is not available')}</option>}
      </select>
      <small className="hint">
        {missing
          ? t('고른 AI를 지금 쓸 수 없습니다(삭제·터미널 꺼짐·미설치). 시작할 때 다시 고르게 됩니다.', 'The chosen AI is not available now (removed, terminal off, or not installed). You will be asked to choose again.')
          : t('새 창의 빈 패널을 열 때 이것을 먼저 보여 줍니다. 열려 있는 대화와 터미널은 바뀌지 않습니다.', 'A new empty panel shows this first. Open conversations and terminals do not change.')}
      </small>
    </label>
  );
}
