import { t } from '../../lib/i18n';
import { limitViews, type LimitLevel, type LimitRow } from './limits';
import './sessions.css';

export interface LimitsSectionProps {
  /** The account's name ("Codex"). */
  title?: string;
  /** Nothing is shown when there are no valid rows: an unknown limit is never guessed. */
  rows: readonly LimitRow[] | null | undefined;
  /** Where the numbers come from, and the account's config folder. */
  source?: string;
  account?: string;
  /**
   * Why there may be no rows. 'unsupported': this CLI does not report a limit, and the section says so.
   * 'loading' and 'none': nothing is shown. Without a mode the rows decide.
   */
  mode?: 'unsupported' | 'loading' | 'none';
  /** ms; for tests and for a clock that ticks. */
  now?: number;
}

const LEVEL_TEXT: Record<LimitLevel, () => string> = {
  ok: () => '',
  low: () => t('적음', 'low'),
  out: () => t('거의 없음', 'almost out'),
};

/** The "남은 한도" part of the session menu: one row per window with a bar, the remaining and used percent and the reset time. */
export function LimitsSection({ title, rows, mode, source, account, now = Date.now() }: LimitsSectionProps) {
  const heading = title ? t(`${title} 남은 한도`, `${title} remaining limit`) : t('남은 한도', 'Remaining limit');
  if (mode === 'unsupported') {
    return (
      <section className="ss-limits" data-testid="limits-section" aria-label={t('남은 한도', 'Remaining limit')}>
        <h4>{heading}</h4>
        <p className="ss-note">{t('남은 한도를 알려주지 않음', 'This CLI does not report a remaining limit')}</p>
      </section>
    );
  }
  if (mode) return null;
  const views = limitViews(rows, now);
  if (!views.length) return null;
  const exhausted = views.some((v) => v.exhausted);
  return (
    <section className="ss-limits" data-testid="limits-section" aria-label={t('남은 한도', 'Remaining limit')}>
      <h4>{heading}</h4>
      <ul>
        {views.map((v, i) => (
          <li key={`${v.label}-${i}`} className={`ss-lim ${v.level}`} data-level={v.level} data-testid={`limit-${v.label}`}>
            <span className="ss-lim-label">{v.label}</span>
            <span
              className="ss-meter"
              role="meter"
              aria-label={v.label}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={v.remainingPercent}
              aria-valuetext={[t(`${v.remainingPercent}% 남음`, `${v.remainingPercent}% left`), LEVEL_TEXT[v.level]()].filter(Boolean).join(', ')}
            >
              <i style={{ width: `${v.remainingPercent}%` }} />
            </span>
            <span className="ss-lim-pct">{t(`${v.remainingPercent}% 남음`, `${v.remainingPercent}% left`)}</span>
            <span className="ss-lim-detail">
              {t(`${v.usedPercent}% 사용`, `${v.usedPercent}% used`)}
              {v.resetText && ` · ${t(`${v.resetText} 초기화`, `resets ${v.resetText}`)}`}
            </span>
          </li>
        ))}
      </ul>
      {exhausted && <p className="ss-lim-hint">{t('한도를 다 썼습니다. 다른 계정으로 새 터미널을 열어 보세요.', 'This limit is used up. Open a new terminal with another account.')}</p>}
      {(source || account) && (
        <p className="ss-note">
          {source && t(`출처: ${source}`, `Source: ${source}`)}
          {source && account && ' · '}
          {account && t(`계정: ${account}`, `Account: ${account}`)}
        </p>
      )}
    </section>
  );
}
