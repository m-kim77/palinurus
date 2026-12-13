import type { ActivityEntry } from '../../../lib/activity/activity';
import { t } from '../../../lib/i18n';
import { Shrimp } from './Shrimp';

interface ActivityBarProps {
  work: ActivityEntry[];
  /** The tabs the panel knows, for their titles. */
  tabs: chrome.tabs.Tab[];
}

/** Brings the tab forward, and its window. */
async function goToTab(tabId: number) {
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
  if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
}

/** "지금 사용 중": who works in which tab with which tool, with a way to that tab and to stop it. */
export function ActivityBar({ work, tabs }: ActivityBarProps) {
  if (!work.length) return null;
  return (
    <section className="activity-bar" data-testid="activity-bar" aria-label={t('지금 사용 중', 'Working now')}>
      <div className="activity-head">
        {t('지금 사용 중', 'Working now')} · {work.length}
      </div>
      {work.map((w) => {
        // The page writes its title: shown as text only, cut short.
        const title = tabs.find((x) => x.id === w.tabId)?.title?.trim() || t('탭', 'Tab');
        return (
          <div className="activity-row" key={w.id} data-testid={`activity-${w.source}`}>
            <span className="activity-pulse" style={{ background: w.brand.color }} />
            <Shrimp color={w.brand.color} />
            <span className="activity-main">
              {/* One line: in the column each bare text node would be its own row. */}
              <span className="activity-what">
                <b>{w.who}</b> · {w.verb}
              </span>
              <span className="activity-tab">
                {title} · {w.tool}
              </span>
            </span>
            <button className="link" data-testid="activity-go" onClick={() => void goToTab(w.tabId)}>
              {t('탭으로 가기', 'Go to tab')}
            </button>
            {w.stop && (
              <button className="link" data-testid="activity-stop" onClick={w.stop}>
                {t('멈춤', 'Stop')}
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
}
