import { useEffect, useRef, useState } from 'react';
import { BrowserController, isControllableUrl } from '../../../lib/browser/actions';
import { consoleLog, describeRemote } from '../../../lib/browser/console';
import { debuggerManager } from '../../../lib/browser/debugger';
import { runGroups } from './console-groups';
import { t } from '../../../lib/i18n';

// Manual expressions stay in this view, separate from page logs sent to the agent.
export function ConsolePrompt({ target }: { target: chrome.tabs.Tab | null }) {
  const [draft, setDraft] = useState('');
  const runs = consoleLog.scripts.filter(r => r.tabId === target?.id);
  const last = runs.at(-1);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const tabId = target?.id;
  const url = target?.url;
  const enabled = tabId != null && isControllableUrl(url);
  const host = enabled && url ? new URL(url).hostname || 'file' : '';
  useEffect(() => {
    const el = results.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [last, runs.length]);

  async function run() {
    const code = draft.trim();
    if (!enabled || busy || !code) return;
    setBusy(true);
    setDraft('');
    input.current?.focus();
    const browser = new BrowserController(tabId);
    const logs: string[] = [];
    let unsubscribe: (() => void) | undefined;
    const finish = consoleLog.startScript(tabId, 'manual', code);
    let output = '';
    let failed = false;
    try {
      if ((await browser.tab()).url !== url || !input.current) throw new Error(t('대상 페이지가 바뀌었습니다.', 'Target page changed.'));
      await debuggerManager.attach(tabId);
      if ((await browser.tab()).url !== url || !input.current) {
        throw new Error(t('대상 페이지가 바뀌어 실행하지 않았습니다.', 'The target page changed. Nothing ran.'));
      }
      unsubscribe = debuggerManager.onEvent((id, method, params) => {
        if (id !== tabId || method !== 'Runtime.consoleAPICalled' || logs.length >= 50) return;
        if (['log', 'info', 'debug'].includes(params.type)) {
          logs.push((params.args ?? []).map(describeRemote).join(' ').slice(0, 1000));
        }
      });
      output = await browser.evaluateJs(code);
    } catch (error) {
      failed = true;
      output = error instanceof Error ? error.message : String(error);
    } finally {
      unsubscribe?.();
      setBusy(false);
    }
    finish([...logs, output].join('\n'), failed);
  }

  return (
    <div className="js-console">
      {!!runs.length && <div className="js-results mono" ref={results} role="log">
        {runGroups(runs).map(({ item: { id, code, output, failed, source }, count }) => (
          <div key={id} data-testid="js-entry">
            <div className="muted">{count > 1 && <span className="console-count" data-testid="js-count">{count}</span>}<b>{source === 'AI' ? 'AI' : t('직접 입력', 'You')}</b> › {code}</div>
            <div className={failed ? 'bad' : ''} data-testid="js-output">{output ?? t('실행 중…', 'Running…')}</div>
          </div>
        ))}
      </div>}
      <div className="js-prompt">
        <span className="ell small muted" title={host}>{host}</span>
        <textarea ref={input} className="mono" data-testid="js-input" aria-label={t('JavaScript 입력', 'Enter JavaScript')}
          placeholder={enabled ? t('JavaScript 입력', 'Enter JavaScript') : t('웹페이지를 선택하세요', 'Select a web page')}
          rows={Math.min(5, draft.split('\n').length)} spellCheck={false} disabled={!enabled}
          value={draft} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (!e.repeat) void run();
            } else if (e.key === 'ArrowUp' && !draft && runs.some(r => r.source === 'manual')) {
              e.preventDefault();
              setDraft(runs.filter(r => r.source === 'manual').at(-1)!.code);
            }
          }} />
        <button className="small-btn" data-testid="js-run" disabled={!enabled || !draft.trim() || busy}
          title={t('Enter로 실행 · Shift+Enter로 줄바꿈', 'Enter to run · Shift+Enter for a new line')}
          onClick={() => void run()}>{busy ? '…' : t('실행', 'Run')}</button>
      </div>
    </div>
  );
}
