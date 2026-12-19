// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { ISSUE_NEW_URL, ISSUE_TEMPLATE, reportOfRun } from '../../src/lib/delegate/report';
import type { Diagnosis } from '../../src/lib/delegate/diagnose';
import type { DelegateRecord } from '../../src/lib/delegate/types';
import { DelegateRuns } from '../../src/sidepanel/components/DelegateRuns';
import { CaptureShare } from '../../src/sidepanel/sessions/capture-share';
import type { DelegatePanelState } from '../../src/sidepanel/bridge-delegate';
import { SECRET_NEEDED, SECRET_NOTE, SECRET_TOOL, diagnosis, record } from './delegate-panel-fixtures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
setLang('en');

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

interface Setup {
  runs: DelegateRecord[];
  diagnoses?: Record<string, Diagnosis>;
  diagnosing?: string[];
}

function show({ runs, diagnoses = {}, diagnosing = [] }: Setup) {
  const stop = vi.fn();
  const delegates: DelegatePanelState = { runs, diagnosisOf: (r) => diagnoses[r], isDiagnosing: (r) => diagnosing.includes(r), stop };
  act(() => root.render(<DelegateRuns delegates={delegates} />));
  return { stop };
}

const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const open = (run: string) => click(host.querySelector(`[data-run="${run}"] [data-testid="delegate-row-open"]`));

const done = (o: Partial<DelegateRecord> = {}) => record({ state: 'done', reason: 'max-steps', outcome: 'partial', endedAt: 1_700_000_005_000, ...o });

describe('the delegate section', () => {
  it('shows nothing when there is no run', () => {
    show({ runs: [] });
    expect(q('delegate-runs')).toBeNull();
  });

  it('lists running, waiting and finished runs, each in its own group', () => {
    show({
      runs: [
        record({ run: 'r1' }),
        record({ run: 'r2', state: 'waiting_user', wait: { id: 'w', kind: 'user', reason: 'login', message: 'Log in please', deadline: 1 } }),
        done({ run: 'r3', reason: 'answer', outcome: 'unverified' }),
      ],
    });

    expect(all('delegate-group-running')[0].textContent).toContain('Codex');
    expect(q('delegate-group-running')?.querySelectorAll('[data-testid="delegate-row"]')).toHaveLength(1);
    expect(q('delegate-group-waiting')?.textContent).toContain('waiting for you');
    expect(q('delegate-group-done')?.textContent).toContain('answered');
    expect(q('delegate-group-running')?.textContent).toContain('LM Studio · gemma-3-27b');
  });

  it('puts a stop button on running and waiting rows only, and it stops that run', () => {
    const { stop } = show({ runs: [record({ run: 'r1' }), done({ run: 'r3' })] });

    expect(all('delegate-stop')).toHaveLength(1);
    click(q('delegate-stop'));

    expect(stop).toHaveBeenCalledWith('r1');
  });

  it('shows the steps, the answer and the plan of a run in its detail', () => {
    show({ runs: [done({ run: 'r1', answer: 'The deadline is 3 March.', notes: ['Looking at the page'], plan: [{ text: 'Open it', status: 'done' }] })] });

    expect(q('delegate-detail')).toBeNull();
    open('r1');

    expect(q('delegate-steps')?.textContent).toContain('Read page');
    expect(q('delegate-steps')?.textContent).toContain('Click [3]');
    expect(q('delegate-answer')?.textContent).toBe('The deadline is 3 March.');
    expect(q('delegate-notes')?.textContent).toContain('Looking at the page');
    expect(q('delegate-plan')?.textContent).toContain('Open it');
  });

  it('draws the model’s words as plain text, not markup', () => {
    show({ runs: [done({ run: 'r1', answer: '<img src=x onerror=alert(1)><b>hi</b>' })] });
    open('r1');

    expect(q('delegate-answer')?.textContent).toBe('<img src=x onerror=alert(1)><b>hi</b>');
    expect(q('delegate-answer')?.querySelector('img, b')).toBeNull();
  });
});

describe('the stuck diagnosis in the panel', () => {
  it('shows the report button as asking while the question is open, with no report yet', () => {
    show({ runs: [done({ run: 'r1' })], diagnosing: ['r1'] });
    open('r1');

    const button = q('delegate-report-button') as HTMLButtonElement;
    expect(button.dataset.state).toBe('diagnosing');
    expect(button.disabled).toBe(true);
    expect(q('delegate-report')).toBeNull();
  });

  it('has no report button for a run that is not stuck, or when no question was asked', () => {
    show({ runs: [done({ run: 'r1', reason: 'aborted', outcome: 'partial' }), done({ run: 'r2' })] });
    open('r1');
    expect(q('delegate-report-button')).toBeNull();
    open('r2');
    expect(q('delegate-report-button')).toBeNull();
  });

  it('shows the stored diagnosis: why it got stuck, its evidence, and the model’s words in a block marked local', () => {
    const r = done({ run: 'r1' });
    show({ runs: [r], diagnoses: { r1: diagnosis() } });
    open('r1');

    expect(q('delegate-blocked')?.textContent).toContain('a needed tool is missing');
    expect(q('delegate-blocked')?.textContent).toContain('save file');
    expect(q('delegate-blocked')?.textContent).toContain('step 2: click failed');
    const local = q('delegate-local-only')!;
    expect(local.textContent).toContain('Shown only here');
    expect(local.textContent).toContain(SECRET_NOTE);
    expect(local.textContent).toContain(SECRET_NEEDED);
    expect(local.textContent).toContain(SECRET_TOOL);
    // The model’s words are only inside that block.
    const outside = q('delegate-detail')!.cloneNode(true) as HTMLElement;
    outside.querySelector('[data-testid="delegate-local-only"]')?.remove();
    expect(outside.textContent).not.toContain(SECRET_NOTE);
    expect(outside.textContent).not.toContain(SECRET_NEEDED);
    expect(outside.textContent).not.toContain(SECRET_TOOL);
  });
});

describe('the report preview', () => {
  const r = done({ run: 'r1' });
  const d = diagnosis();

  it('shows exactly the text report.ts builds, before anything can be opened', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    show({ runs: [r], diagnoses: { r1: d } });
    open('r1');
    expect(q('delegate-report')).toBeNull();

    click(q('delegate-report-button'));

    const expected = reportOfRun(r, d, 'unknown');
    expect((q('delegate-report-text') as HTMLTextAreaElement).value).toBe(expected.body);
    expect(q('delegate-report-title')?.textContent).toBe(expected.title);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('opens GitHub only through a link the user clicks, with the template and the same text, and sends nothing itself', () => {
    const fetchSpy = vi.fn();
    const beacon = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon, clipboard: { writeText: vi.fn() } });
    show({ runs: [r], diagnoses: { r1: d } });
    open('r1');
    click(q('delegate-report-button'));

    const link = q('delegate-report-open') as HTMLAnchorElement;
    const url = new URL(link.href);
    expect(`${url.origin}${url.pathname}`).toBe(ISSUE_NEW_URL);
    expect(url.searchParams.get('template')).toBe(ISSUE_TEMPLATE);
    expect(url.searchParams.get('report')).toBe(reportOfRun(r, d, 'unknown').body);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('puts none of the model’s words, the task or the answer in the preview or the link', () => {
    const run = done({ run: 'r1', task: 'TASK-TEXT-abc', answer: 'ANSWER-TEXT-abc' });
    show({ runs: [run], diagnoses: { r1: d } });
    open('r1');
    click(q('delegate-report-button'));

    const preview = (q('delegate-report-text') as HTMLTextAreaElement).value;
    const href = decodeURIComponent((q('delegate-report-open') as HTMLAnchorElement).href);
    for (const text of [preview, href, q('delegate-report')!.textContent ?? '']) {
      for (const secret of [SECRET_NOTE, SECRET_NEEDED, SECRET_TOOL, 'TASK-TEXT-abc', 'ANSWER-TEXT-abc']) expect(text).not.toContain(secret);
    }
  });

  it('follows the user’s edits in the link and copies the edited text', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    show({ runs: [r], diagnoses: { r1: d } });
    open('r1');
    click(q('delegate-report-button'));

    const area = q('delegate-report-text') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(area, 'my own words');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => click(q('delegate-report-copy')));

    expect(new URL((q('delegate-report-open') as HTMLAnchorElement).href).searchParams.get('report')).toBe('my own words');
    expect(writeText).toHaveBeenCalledWith('my own words');
    vi.unstubAllGlobals();
  });
});

describe('the "새 캡처 공유" choice', () => {
  const stateOf = (runs: DelegateRecord[]): DelegatePanelState => ({ runs, diagnosisOf: () => undefined, isDiagnosing: () => false, stop: vi.fn() });

  it('is not offered where no choice store is given (Settings)', () => {
    act(() => root.render(<DelegateRuns delegates={stateOf([record({ run: 'r1' })])} />));
    open('r1');

    expect(q('delegate-share-captures')).toBeNull();
  });

  it('is off by default, and turning it on is per run', () => {
    const share = new CaptureShare();
    act(() => root.render(<DelegateRuns delegates={stateOf([record({ run: 'r1' }), record({ run: 'r2' })])} shareCaptures={share} />));
    open('r1');

    const box = q('delegate-share-captures') as HTMLInputElement;
    expect(box.checked).toBe(false);
    click(box);

    expect(share.shared('r1')).toBe(true);
    expect(share.shared('r2')).toBe(false);
    expect((q('delegate-share-captures') as HTMLInputElement).checked).toBe(true);
  });

  it('cannot be changed once the run is done', () => {
    const share = new CaptureShare();
    share.set('r3', true);
    act(() => root.render(<DelegateRuns delegates={stateOf([done({ run: 'r3' })])} shareCaptures={share} />));
    open('r3');

    expect((q('delegate-share-captures') as HTMLInputElement).disabled).toBe(true);
  });

  it('shows only the runs the session screen accepts', () => {
    act(() => root.render(<DelegateRuns delegates={stateOf([record({ run: 'r1' }), record({ run: 'r2' })])} only={(r) => r.run === 'r2'} />));

    expect(all('delegate-row')).toHaveLength(1);
    expect(all('delegate-row')[0].getAttribute('data-run')).toBe('r2');
  });
});
