import { useEffect, useState } from 'react';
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

/**
 * The titles of the tabs work is shown in. The panel knows the chat's tabs; an MCP session's tabs
 * are its lane's, not the chat's, so their titles are read from Chrome (and kept as pages change them).
 */
function useTabTitles(ids: readonly number[]): ReadonlyMap<number, string> {
  const [titles, setTitles] = useState<ReadonlyMap<number, string>>(new Map());
  const key = [...new Set(ids)].sort().join(',');
  useEffect(() => {
    if (!key || !chrome.tabs?.get) return;
    let live = true;
    const wanted = key.split(',').map(Number);
    const read = async () => {
      const tabs = await Promise.all(wanted.map((id) => chrome.tabs.get(id).catch(() => undefined)));
      if (live) setTitles(new Map(tabs.flatMap((t) => (t?.id != null ? [[t.id, t.title ?? ''] as [number, string]] : []))));
    };
    const onUpdated = (id: number, info: { title?: string }) => {
      if (info.title !== undefined && wanted.includes(id)) void read();
    };
    void read();
    chrome.tabs.onUpdated?.addListener(onUpdated);
    return () => {
      live = false;
      chrome.tabs.onUpdated?.removeListener(onUpdated);
    };
  }, [key]);
  return titles;
}

/** "지금 사용 중": who works in which tab with which tool, with a way to that tab and to stop it. */
export function ActivityBar({ work, tabs }: ActivityBarProps) {
  const read = useTabTitles(work.map((w) => w.tabId));
  if (!work.length) return null;
  return (
    <section className="activity-bar" data-testid="activity-bar" aria-label={t('지금 사용 중', 'Working now')}>
      <div className="activity-head">
        {t('지금 사용 중', 'Working now')} · {work.length}
      </div>
      {work.map((w) => {
        // The page writes its title: shown as text only, cut short.
        const title = (tabs.find((x) => x.id === w.tabId)?.title ?? read.get(w.tabId))?.trim() || t('탭', 'Tab');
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
