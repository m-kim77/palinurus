import { useCallback, useEffect, useState } from 'react';
import { requestRunEdit } from '../../../lib/agent/run-edits';
import { migrateAutomationStore, type AutomationStore, type RunRef } from '../../../lib/agent/suites';
import { maskEntry, maskText } from '../../../lib/browser/net-copy';
import { maskedUrl } from '../../../lib/mask';
import { chatItemKey, CHATS_INDEX_KEY, deleteChatSession, listChatSessions, loadChatSession } from '../../../lib/chats/store';
import { t } from '../../../lib/i18n';
import { deleteSavedRequests, listSavedRequests, loadSavedRequests, NETRUNS_INDEX_KEY, SAVE_REQUESTS_MODES, DEFAULT_SAVE_REQUESTS } from '../../../lib/netruns/store';
import type { Settings } from '../../../lib/settings';
import { formatStorageSize, runStorageItems, type StorageItem, type StorageKind } from '../../../lib/storage-items';
import { MaskToggle, saveFile, useCopy } from '../devtools/shared';
import { InfoField } from './fields';

const AUTOMATION_KEY = 'automation';
const KINDS: StorageKind[] = ['chat', 'run', 'shots', 'requests'];

function kindTitle(kind: StorageKind): string {
  switch (kind) {
    case 'chat':
      return t('대화', 'Chats');
    case 'run':
      return t('자동화 실행', 'Automation runs');
    case 'shots':
      return t('화면 (실패 시점 스크린샷)', 'Screenshots (taken at a failure)');
    case 'requests':
      return t('저장된 요청', 'Saved requests');
  }
}

async function readAutomation(): Promise<AutomationStore> {
  const r = await chrome.storage.local.get(AUTOMATION_KEY);
  return migrateAutomationStore(r[AUTOMATION_KEY]);
}

async function loadItems(): Promise<StorageItem[]> {
  const [chats, automation, requests] = await Promise.all([listChatSessions(), readAutomation(), listSavedRequests()]);
  const chatItems = await Promise.all(
    chats.map(async (c) => ({ key: `chat:${c.id}`, kind: 'chat' as const, label: c.title, at: c.updatedAt, bytes: await chrome.storage.local.getBytesInUse(chatItemKey(c.id)), id: c.id })),
  );
  const requestItems = requests.map((m) => ({
    key: `requests:${m.id}`,
    kind: 'requests' as const,
    label: t(`${m.suiteName ? `${m.suiteName} · ` : ''}${m.title} · 요청 ${m.requestCount}건`, `${m.suiteName ? `${m.suiteName} · ` : ''}${m.title} · ${m.requestCount} request${m.requestCount === 1 ? '' : 's'}`),
    at: m.savedAt,
    bytes: m.bytes,
    id: m.id,
  }));
  return [...chatItems, ...runStorageItems(automation), ...requestItems];
}

/** The stored data behind the chosen items, for a file or the clipboard. Saved requests are masked unless switched off. */
async function exportData(items: StorageItem[], mask: boolean): Promise<string> {
  const automation = await readAutomation();
  const runOf = (ref?: RunRef) => automation.suites.find((s) => s.id === ref?.suiteId)?.history?.find((h) => h.meta.startedAt === ref?.startedAt);
  const data = await Promise.all(
    items.map(async (item) => {
      if (item.kind === 'chat') return loadChatSession(item.id ?? '');
      if (item.kind === 'requests') {
        const set = await loadSavedRequests(item.id ?? '');
        if (!set || !mask) return set;
        return { ...set, entries: set.entries.map(maskEntry), console: set.console.map((c) => ({ ...c, text: maskText(c.text), ...(c.url ? { url: maskedUrl(c.url) } : {}) })) };
      }
      const run = runOf(item.ref);
      if (item.kind === 'run') return run ?? null;
      return (run?.results ?? []).filter((r) => r.screenshot).map((r) => ({ title: r.title, screenshot: r.screenshot }));
    }),
  );
  return JSON.stringify({ exportedAt: new Date().toISOString(), items: items.map((item, i) => ({ kind: item.kind, label: item.label, at: item.at, data: data[i] })) }, null, 2);
}

async function deleteItems(items: StorageItem[]): Promise<void> {
  for (const item of items.filter((i) => i.kind === 'chat')) await deleteChatSession(item.id ?? '');
  const requestIds = items.filter((i) => i.kind === 'requests').map((i) => i.id ?? '');
  if (requestIds.length) await deleteSavedRequests(requestIds);
  const refs = (kind: StorageKind) => items.filter((i) => i.kind === kind && i.ref).map((i) => i.ref!);
  const runs = refs('run');
  // A run that is deleted takes its screenshots with it.
  const shots = refs('shots').filter((r) => !runs.some((x) => x.suiteId === r.suiteId && x.startedAt === r.startedAt));
  const applied = [shots.length ? requestRunEdit({ kind: 'delete-screenshots', runs: shots }) : true, runs.length ? requestRunEdit({ kind: 'delete-runs', runs }) : true];
  if (applied.includes(false)) throw new Error(t('자동화 실행을 지우지 못했습니다. 패널을 다시 열고 시도하세요.', 'Could not delete the automation runs. Reopen the panel and try again.'));
}

interface StorageSectionProps {
  settings: Settings;
  save: (s: Settings) => void;
}

/** What the extension keeps on this computer, by kind and size, with deleting, copying and exporting of the chosen items. */
export function StorageSection({ settings, save }: StorageSectionProps) {
  const [items, setItems] = useState<StorageItem[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [mask, setMask] = useState(true);
  const [error, setError] = useState('');
  const copier = useCopy();

  const reload = useCallback(() => {
    loadItems()
      .then((next) => {
        setItems(next);
        setPicked((cur) => new Set([...cur].filter((k) => next.some((i) => i.key === k))));
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    chrome.storage.local
      .getBytesInUse(null)
      .then(setTotal)
      .catch(() => setTotal(null));
  }, []);

  useEffect(() => {
    reload();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && (changes[AUTOMATION_KEY] || changes[CHATS_INDEX_KEY] || changes[NETRUNS_INDEX_KEY])) reload();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [reload]);

  const chosen = (items ?? []).filter((i) => picked.has(i.key));
  const chosenBytes = chosen.reduce((n, i) => n + i.bytes, 0);
  const toggle = (keys: string[], on: boolean) => {
    setConfirming(false);
    setPicked((cur) => {
      const next = new Set(cur);
      for (const k of keys) (on ? next.add(k) : next.delete(k));
      return next;
    });
  };

  const run = async (work: () => Promise<void>) => {
    setError('');
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const about = t(
    '케이스가 보낸 요청과 콘솔 메시지를 이 컴퓨터에 남겨서, 결과 줄의 "요청 보기"로 다시 엽니다. 쿠키와 토큰이 그대로 들어 있을 수 있습니다. 전체 50MB를 넘으면 오래된 것부터 지웁니다.',
    'Keeps the requests and console messages of a case on this computer, to reopen from "View requests" on its result row. They can hold cookies and tokens as sent. Past 50 MB in all, the oldest go first.',
  );
  return (
    <section id="set-storage" data-testid="storage-section">
      <h3>{t('저장 공간', 'Storage')}</h3>
      <InfoField label={t('자동화를 실행할 때 요청 저장', 'Save requests when automation runs')} info={about}>
        {(id) => (
          <select
            id={id}
            data-testid="save-requests"
            value={settings.saveRequests ?? DEFAULT_SAVE_REQUESTS}
            onChange={(e) => {
              const mode = SAVE_REQUESTS_MODES.find((m) => m === e.target.value);
              if (mode) save({ ...settings, saveRequests: mode });
            }}
          >
            <option value="off">{t('끔', 'Off')}</option>
            <option value="failed">{t('통과하지 못한 케이스만', 'Only cases that did not pass')}</option>
            <option value="all">{t('모든 케이스', 'Every case')}</option>
          </select>
        )}
      </InfoField>

      {total != null && (
        <p className="small muted" data-testid="storage-total">
          {t(`이 확장이 쓰는 저장 공간: ${formatStorageSize(total)}`, `Storage used by this extension: ${formatStorageSize(total)}`)}
        </p>
      )}
      {items == null && !error && <p className="small muted">{t('불러오는 중…', 'Loading…')}</p>}
      {items != null && !items.length && <p className="small muted">{t('저장된 대화, 실행, 요청이 없습니다.', 'No chats, runs or requests are stored.')}</p>}

      {KINDS.map((kind) => {
        const group = (items ?? []).filter((i) => i.kind === kind).sort((a, b) => b.at - a.at);
        if (!group.length) return null;
        const keys = group.map((i) => i.key);
        const allOn = keys.every((k) => picked.has(k));
        return (
          <div key={kind} className="store-group" data-testid={`storage-group-${kind}`}>
            <label className="store-head">
              <input type="checkbox" checked={allOn} onChange={(e) => toggle(keys, e.target.checked)} aria-label={t(`${kindTitle(kind)} 전체 선택`, `Select all ${kindTitle(kind)}`)} />
              <span className="grow">
                {kindTitle(kind)} <span className="muted">{group.length}</span>
              </span>
              <span className="num muted">{formatStorageSize(group.reduce((n, i) => n + i.bytes, 0))}</span>
            </label>
            {group.map((item) => (
              <label key={item.key} className="store-row" data-testid="storage-item">
                <input type="checkbox" checked={picked.has(item.key)} onChange={(e) => toggle([item.key], e.target.checked)} />
                <span className="grow ell" title={item.label}>
                  {item.label}
                </span>
                <span className="small muted num">{new Date(item.at).toLocaleDateString()}</span>
                <span className="small muted num store-size">{formatStorageSize(item.bytes)}</span>
              </label>
            ))}
          </div>
        );
      })}

      {error && <div className="status bad">{error}</div>}
      {chosen.length > 0 && (
        <div className="store-actions" data-testid="storage-actions">
          <span className="small grow">{t(`${chosen.length}개 선택 · ${formatStorageSize(chosenBytes)}`, `${chosen.length} selected · ${formatStorageSize(chosenBytes)}`)}</span>
          {chosen.some((i) => i.kind === 'requests') && <MaskToggle mask={mask} onChange={setMask} testId="storage-mask" />}
          {confirming ? (
            <>
              <span className="small bad">{t('지우면 되돌릴 수 없습니다.', 'This cannot be undone.')}</span>
              <button className="ghost" onClick={() => setConfirming(false)} data-testid="storage-delete-cancel">
                {t('취소', 'Cancel')}
              </button>
              <button
                className="danger"
                data-testid="storage-delete-confirm"
                onClick={() =>
                  run(async () => {
                    await deleteItems(chosen);
                    setConfirming(false);
                    setPicked(new Set());
                    reload();
                  })
                }
              >
                {t(`${chosen.length}개 지우기`, `Delete ${chosen.length}`)}
              </button>
            </>
          ) : (
            <>
              <button className="ghost" data-testid="storage-copy" onClick={() => run(async () => copier.copy(await exportData(chosen, mask), t(`${chosen.length}개를 복사했습니다`, `Copied ${chosen.length}`)))}>
                {t('복사', 'Copy')}
              </button>
              <button className="ghost" data-testid="storage-export" onClick={() => run(async () => saveFile(`palinurus-storage-${Date.now()}.json`, await exportData(chosen, mask), 'application/json'))}>
                {t('내보내기', 'Export')}
              </button>
              <button className="danger" data-testid="storage-delete" onClick={() => setConfirming(true)}>
                {t('지우기', 'Delete')}
              </button>
            </>
          )}
        </div>
      )}
      <div className={`small ${copier.failed ? 'bad' : 'muted'}`} role="status" data-testid="storage-note">
        {copier.note}
      </div>
    </section>
  );
}
