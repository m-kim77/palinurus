import { useRef, useState } from 'react';
import { autopilotSites } from '../../../lib/autopilot/gate';
import { csvToLines, parseAllowedActions, parseColumns, parseItems } from '../../../lib/autopilot/parse';
import type { PlanDraft } from '../../../lib/autopilot/prompt';
import { DEFAULT_LIMITS, type AutopilotLimits, type ResultColumn, type RiskyMode } from '../../../lib/autopilot/types';
import { t } from '../../../lib/i18n';
import type { Settings } from '../../../lib/settings';

/** Everything a run starts with, as the user confirmed it. */
export interface StartInput {
  goal: string;
  items: string[];
  columns: ResultColumn[];
  doneWhen: string;
  plan: string;
  limits: AutopilotLimits;
  risky: RiskyMode;
  allowedActions: string[];
  /** The sites the run may touch, as shown and confirmed on this screen. */
  sites: string[];
}

interface AutopilotSetupProps {
  settings: Settings;
  tabUrl?: string;
  /** Why autopilot may not start with the current model, if it may not. */
  block?: string;
  busy: boolean;
  onOpenModels: () => void;
  /** Asks the model for a plan draft. */
  onDraft: (input: { goal: string; items: string[]; columns: ResultColumn[]; doneWhen: string }) => Promise<PlanDraft | null>;
  /** Asks the model to list items from the current page. */
  onList: (goal: string) => Promise<{ text: string; dropped: number } | null>;
  onStart: (input: StartInput) => void;
}

/** A list file larger than this is not a list of items. */
const MAX_CSV_BYTES = 2 * 1024 * 1024;
const LIMIT_RANGE: Record<keyof AutopilotLimits, [number, number]> = { attempts: [1, 5], steps: [3, 60], failStreak: [2, 20], minutes: [0, 1440] };

function clampLimits(l: AutopilotLimits): AutopilotLimits {
  const clamp = (key: keyof AutopilotLimits) => Math.min(LIMIT_RANGE[key][1], Math.max(LIMIT_RANGE[key][0], Math.round(Number(l[key]) || 0)));
  return { attempts: clamp('attempts'), steps: clamp('steps'), failStreak: clamp('failStreak'), minutes: clamp('minutes') };
}

/** The "plan" screen: what to do, on which items, and the draft the user confirms before anything runs. */
export function AutopilotSetup({ settings, tabUrl, block, busy, onOpenModels, onDraft, onList, onStart }: AutopilotSetupProps) {
  const [goal, setGoal] = useState('');
  const [itemsText, setItemsText] = useState('');
  const [columnsText, setColumnsText] = useState('');
  const [doneWhen, setDoneWhen] = useState('');
  const [limits, setLimits] = useState<AutopilotLimits>({ ...DEFAULT_LIMITS, steps: settings.stepLimit ?? DEFAULT_LIMITS.steps });
  const [risky, setRisky] = useState<RiskyMode>('skip');
  const [allowedText, setAllowedText] = useState('');
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  /** The sites beyond the tab's that the user ticked as allowed (the list as it was when ticked). */
  const [extraOk, setExtraOk] = useState('');
  const [note, setNote] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const { items, dropped } = parseItems(itemsText);
  const columns = parseColumns(columnsText);
  const sites = autopilotSites(settings.siteLimit, tabUrl, items);
  const ready = !!goal.trim() && items.length > 0;
  const extra = sites?.extra.join(', ') ?? '';
  const sitesOk = !!sites && (!extra || extraOk === extra);
  const maxSteps = items.length * clampLimits(limits).attempts * clampLimits(limits).steps;
  // A change to what the plan was drafted for makes the draft stale.
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setDraft(null);
  };

  const makeDraft = async () => {
    const made = await onDraft({ goal: goal.trim(), items, columns, doneWhen: doneWhen.trim() });
    if (!made) return;
    setDraft(made);
    if (!doneWhen.trim()) setDoneWhen(made.doneWhen);
  };

  const loadCsv = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_CSV_BYTES) return setNote(t('파일이 너무 큽니다(2MB까지).', 'The file is too large (up to 2 MB).'));
    setNote('');
    const lines = csvToLines(await file.text());
    edit(setItemsText)(itemsText.trim() ? `${itemsText.trimEnd()}\n${lines}` : lines);
  };

  const listFromPage = async () => {
    const found = await onList(goal.trim());
    if (!found) return;
    setNote(found.dropped ? t(`다른 사이트로 가는 링크 ${found.dropped}개는 넣지 않았습니다.`, `${found.dropped} links to other sites were left out.`) : found.text ? '' : t('이 페이지에서 항목을 찾지 못했습니다.', 'No items were found on this page.'));
    if (found.text) edit(setItemsText)(itemsText.trim() ? `${itemsText.trimEnd()}\n${found.text}` : found.text);
  };

  const limitField = (key: keyof AutopilotLimits, label: string) => (
    <label className="ap-limit">
      <span>{label}</span>
      <input type="number" min={LIMIT_RANGE[key][0]} max={LIMIT_RANGE[key][1]} value={limits[key]} data-testid={`ap-limit-${key}`} onChange={(e) => setLimits({ ...limits, [key]: Number(e.target.value) })} />
    </label>
  );

  return (
    <div className="auto-view ap-setup" data-testid="ap-setup">
      {block && (
        <div className="card first-run" data-testid="ap-block">
          <b>{t('이 모델로는 오토파일럿을 켤 수 없습니다', 'Autopilot cannot be switched on with this model')}</b>
          <p className="hint small">{block}</p>
          <button className="ghost" data-testid="ap-open-models" onClick={onOpenModels}>
            {t('설정에서 적성 테스트 열기', 'Open the aptitude test in Settings')}
          </button>
        </div>
      )}
      <label className="field">
        <span>{t('목표 (항목 하나에 할 일)', 'Goal (what to do for one item)')}</span>
        <textarea rows={2} value={goal} data-testid="ap-goal" placeholder={t('예: 이 상품 페이지에서 가격과 재고를 읽어 와', 'e.g. Read the price and stock from this product page')} onChange={(e) => edit(setGoal)(e.target.value)} />
      </label>
      <label className="field">
        <span>
          {t('항목 목록 (한 줄에 하나: 링크나 설명)', 'Items (one per line: a link or a description)')}
          {items.length ? ` · ${items.length}` : ''}
        </span>
        <textarea rows={5} className="mono" value={itemsText} data-testid="ap-items" onChange={(e) => edit(setItemsText)(e.target.value)} />
      </label>
      {dropped > 0 && <p className="hint small warn">{t(`한 번에 ${items.length}개까지 됩니다. 뒤의 ${dropped}개는 빠집니다.`, `Up to ${items.length} items per run; the last ${dropped} are left out.`)}</p>}
      <div className="row">
        <button className="ghost" data-testid="ap-list-from-page" disabled={busy || !!block} onClick={listFromPage}>
          {t('AI가 이 페이지에서 목록 만들기', 'Have the AI list items from this page')}
        </button>
        <button className="ghost" data-testid="ap-csv" disabled={busy} onClick={() => fileRef.current?.click()}>
          {t('CSV 불러오기', 'Load a CSV')}
        </button>
        <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" hidden data-testid="ap-csv-file" onChange={(e) => void loadCsv(e.target.files?.[0]).then(() => (e.target.value = ''))} />
      </div>
      {note && (
        <p className="hint small warn" data-testid="ap-note" role="status">
          {note}
        </p>
      )}
      <label className="field">
        <span>{t('결과 열 (쉼표로 구분, 없어도 되는 열은 끝에 ?)', 'Result columns (comma-separated; end an optional one with ?)')}</span>
        <input value={columnsText} data-testid="ap-columns" placeholder={t('가격, 재고, 비고?', 'price, stock, note?')} onChange={(e) => edit(setColumnsText)(e.target.value)} />
      </label>
      <label className="field">
        <span>{t('완료 기준 (한 문장, 비워 두면 AI가 제안)', 'Done when (one sentence; left empty, the AI proposes one)')}</span>
        <input value={doneWhen} data-testid="ap-done-when" onChange={(e) => setDoneWhen(e.target.value)} />
      </label>
      <details className="ap-fold" data-testid="ap-options">
        <summary>{t('한도와 위험 버튼', 'Limits and risky buttons')}</summary>
        <div className="ap-limits">
          {limitField('attempts', t('항목당 시도', 'Tries per item'))}
          {limitField('steps', t('항목당 단계', 'Steps per item'))}
          {limitField('failStreak', t('연속 실패 시 멈춤', 'Pause after failures in a row'))}
          {limitField('minutes', t('전체 시간(분, 0=없음)', 'Total minutes (0 = none)'))}
        </div>
        <fieldset className="ap-risky">
          <legend>{t('결제·삭제·전송 버튼을 만나면', 'At a pay / delete / send button')}</legend>
          <label className="check">
            <input type="radio" name="ap-risky" checked={risky === 'skip'} data-testid="ap-risky-skip" onChange={() => setRisky('skip')} />
            <span>{t('누르지 않고 그 항목을 "확인 필요"로 남긴 뒤 다음으로 (권장)', 'Do not press it; mark the item "Needs a look" and go on (recommended)')}</span>
          </label>
          <label className="check">
            <input type="radio" name="ap-risky" checked={risky === 'ask'} data-testid="ap-risky-ask" onChange={() => setRisky('ask')} />
            <span>{t('멈춰서 이 패널에서 물어보기 (지켜볼 때)', 'Stop and ask in this panel (when you are watching)')}</span>
          </label>
          <label className="field">
            <span>{t('묻지 않고 눌러도 되는 버튼 (이름 전체를 정확히, 쉼표로 구분, 비워 두면 없음)', 'Buttons that may be pressed without asking (the exact whole name, comma-separated; empty = none)')}</span>
            <input value={allowedText} data-testid="ap-allowed" placeholder={t('예: 삭제', 'e.g. delete')} onChange={(e) => setAllowedText(e.target.value)} />
          </label>
        </fieldset>
      </details>

      {draft && (
        <div className="card ap-plan" data-testid="ap-plan">
          <b>{t('계획 초안', 'Plan draft')}</b>
          {draft.how && <p className="ap-pre">{draft.how}</p>}
          {draft.risks && (
            <>
              <small className="muted">{t('예상되는 막힘', 'What may block it')}</small>
              <p className="ap-pre">{draft.risks}</p>
            </>
          )}
          <p className="hint small" data-testid="ap-sites">
            {sites
              ? t(`이 사이트 안에서만 움직입니다: ${sites.hosts.join(', ')} (${sites.fromSettings ? '설정의 사이트 제한' : '현재 탭과 항목의 사이트'})`, `It will stay within: ${sites.hosts.join(', ')} (${sites.fromSettings ? 'the site limit in Settings' : 'the sites of this tab and of the items'})`)
              : t('움직일 사이트를 정할 수 없습니다. 웹 페이지가 열린 탭에서 시작하거나 항목에 주소를 적으세요.', 'No site can be named. Start from a tab with a web page, or put addresses in the items.')}
          </p>
          {extra && (
            <label className="ap-extra">
              <input type="checkbox" data-testid="ap-extra-sites" checked={extraOk === extra} onChange={(e) => setExtraOk(e.target.checked ? extra : '')} />
              <span>{t(`지금 탭 밖의 사이트도 허용: ${extra}`, `Also allow the sites beyond this tab: ${extra}`)}</span>
            </label>
          )}
          <p className="hint small" data-testid="ap-cost">
            {t(`모델 호출은 많아야 약 ${maxSteps.toLocaleString()}번입니다(항목 ${items.length} × 시도 × 단계). 클라우드 모델은 그만큼 요금이 듭니다.`, `At most about ${maxSteps.toLocaleString()} model calls (${items.length} items × tries × steps). A cloud model is billed for each.`)}
          </p>
        </div>
      )}
      <div className="auto-bar ap-bar">
        {!draft ? (
          <button data-testid="ap-draft" disabled={busy || !ready || !!block} onClick={makeDraft}>
            {busy ? t('작성 중…', 'Drafting…') : t('계획 초안 만들기', 'Draft a plan')}
          </button>
        ) : (
          <button
            data-testid="ap-start"
            disabled={busy || !ready || !!block || !doneWhen.trim() || !sites || !sitesOk}
            onClick={() =>
              sites &&
              onStart({
                goal: goal.trim(),
                items,
                columns,
                doneWhen: doneWhen.trim(),
                plan: [draft.how, draft.risks].filter(Boolean).join('\n\n'),
                limits: clampLimits(limits),
                risky,
                allowedActions: parseAllowedActions(allowedText),
                sites: sites.hosts,
              })
            }
          >
            {t(`이 계획으로 ${items.length}개 시작`, `Start ${items.length} items with this plan`)}
          </button>
        )}
        {draft && !doneWhen.trim() && <p className="hint small warn">{t('완료 기준을 적어야 시작할 수 있습니다.', 'Write a completion criterion to start.')}</p>}
      </div>
    </div>
  );
}
