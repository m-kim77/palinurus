/**
 * The endurance task of the real-model runner: one long list worked through in a single chat run with a
 * 100-step limit. This file holds what only computes: the list, its page, the judgement of what the page
 * recorded, and the summary over runs. tests/e2e/real-endurance.spec.ts runs it; scripts/real-models.ts
 * repeats it over models and thinking depths.
 */
import { THINK_LEVELS, latestRuns, median, sameModel, thinkOf, type DoneRun, type ProviderName, type ThinkLevel } from './real-models-lib.ts';

export type TicketType = 'bug' | 'question' | 'notice';
export type Queue = 'A' | 'B' | 'C';

/** The rule the model is given: which queue a ticket of each type goes to. */
export const QUEUE_OF: Record<TicketType, Queue> = { bug: 'A', question: 'B', notice: 'C' };
const QUEUES: readonly Queue[] = ['A', 'B', 'C'];
const TYPES: readonly TicketType[] = ['bug', 'question', 'notice'];
export const ENDURANCE_ITEMS = 60;
export const ENDURANCE_STEP_LIMIT = 100;
/** Longest stretch of one type, so one button pressed all the way down goes wrong within a few rows. */
const MAX_SAME_IN_A_ROW = 3;

/** Titles carry no word the extension asks about first (pay, buy, delete, send…): nothing may stop the run but the model. */
const TITLES: Record<TicketType, readonly string[]> = {
  bug: ['Login page stays blank', 'Search shows no results', 'Chart is cut off on phones', 'Dark mode loses the menu', 'Export file is empty', 'Date picker shows the wrong month'],
  question: ['How do I change my language?', 'Where is the weekly report?', 'Can two people share a board?', 'How do I print a page?', 'What does the red dot mean?', 'Where are my old drafts?'],
  notice: ['Maintenance window on Friday', 'New office hours next month', 'Help pages were updated', 'Holiday schedule is posted', 'Team photo day on Tuesday', 'Parking level 2 is closed'],
};

export interface Ticket {
  n: number;
  type: TicketType;
  title: string;
}

/** A fixed list: the same tickets in the same order every run, so runs can be compared. */
export function enduranceItems(count: number): Ticket[] {
  // A small linear congruential generator; the constants are the common "Numerical Recipes" ones.
  const next = (seed: number) => (seed * 1664525 + 1013904223) >>> 0;
  const step = (list: Ticket[], seed: number): Ticket[] => {
    if (list.length === count) return list;
    const drawn = TYPES[seed % TYPES.length];
    const tail = list.slice(-MAX_SAME_IN_A_ROW);
    const type = tail.length === MAX_SAME_IN_A_ROW && tail.every((t) => t.type === drawn) ? TYPES[(TYPES.indexOf(drawn) + 1) % TYPES.length] : drawn;
    const title = TITLES[type][(seed >>> 8) % TITLES[type].length];
    return step([...list, { n: list.length + 1, type, title }], next(seed));
  };
  return step([], next(count));
}

/** The practice page: a row per ticket with its type and three queue buttons. A pick cannot be changed; the page keeps them in window.__picks. */
export function endurancePageHtml(items: readonly Ticket[]): string {
  const rows = items
    .map((item) => `<tr data-n="${item.n}"><td>${item.n}</td><td>${item.type}</td><td>${item.title}</td><td>${QUEUES.map((q) => `<button aria-label="Ticket ${item.n}: queue ${q}" onclick="pick(${item.n},'${q}')">${q}</button>`).join(' ')}</td></tr>`)
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Ticket queues</title>
<style>body{font:14px system-ui;margin:16px}td{padding:2px 10px}button{min-width:32px}</style></head><body>
<h1>Ticket queues</h1>
<p>Rule: a <b>bug</b> goes to queue A, a <b>question</b> to queue B, a <b>notice</b> to queue C. A pick cannot be changed.</p>
<p>Sorted: <span id="done">0</span> / ${items.length}</p>
<table><thead><tr><th>#</th><th>Type</th><th>Ticket</th><th>Queue</th></tr></thead><tbody>
${rows}
</tbody></table>
<script>
window.__picks = {};
function pick(n, queue) {
  if (window.__picks[n]) return;
  window.__picks[n] = queue;
  document.querySelector('tr[data-n="' + n + '"] td:last-child').textContent = 'in queue ' + queue;
  document.getElementById('done').textContent = String(Object.keys(window.__picks).length);
}
</script></body></html>`;
}

export interface EnduranceScore {
  total: number;
  /** Tickets given a queue, right or wrong. */
  labelled: number;
  correct: number;
  wrong: number;
  /** How many tickets from the top are right without a gap or a mistake: how far the work went cleanly. */
  cleanUntil: number;
}

/** Judges the picks the page recorded (ticket number → queue) against the rule. */
export function judgeEndurance(items: readonly Ticket[], picks: Readonly<Record<number, string>>): EnduranceScore {
  const isRight = (item: Ticket) => picks[item.n] === QUEUE_OF[item.type];
  const labelled = items.filter((item) => picks[item.n] != null).length;
  const correct = items.filter(isRight).length;
  const firstMiss = items.findIndex((item) => !isRight(item));
  return { total: items.length, labelled, correct, wrong: labelled - correct, cleanUntil: firstMiss === -1 ? items.length : firstMiss };
}

export const END_REASONS = ['completed', 'step-limit', 'repeating', 'gave-up', 'time', 'error'] as const;
/**
 * completed: every ticket right. step-limit: the 100 steps were used up. repeating: the extension stopped a model
 * doing the same thing over and over. gave-up: the model said it was done (or stopped) with tickets left or wrong.
 * time: the run's time limit. error: the model or the server failed.
 */
export type EndReason = (typeof END_REASONS)[number];

export interface RunEnd {
  correct: number;
  total: number;
  /** The run was stopped by the test's time limit. */
  timedOut: boolean;
  /** The panel showed an error message. */
  hasError: boolean;
  /** The notes the panel showed when the run ended. */
  infoText: string;
}

/** Why a run ended, from what the panel showed. */
export function endReason(end: RunEnd): EndReason {
  if (end.correct === end.total) return 'completed';
  if (end.timedOut) return 'time';
  if (end.hasError) return 'error';
  if (/최대 단계|step limit|steps? you set|maximum of \d+ steps/i.test(end.infoText)) return 'step-limit';
  if (/계속 반복|kept doing the same/i.test(end.infoText)) return 'repeating';
  return 'gave-up';
}

/** One run of the endurance task with one model at one thinking depth. */
export interface EnduranceRecord extends DoneRun, EnduranceScore {
  provider: ProviderName;
  seconds: number;
  /** Tool calls the model made. */
  steps: number;
  reason: EndReason;
}

export interface Spread {
  median: number;
  min: number;
  max: number;
}

const spreadOf = (values: readonly number[]): Spread => ({ median: median(values), min: values.length ? Math.min(...values) : 0, max: values.length ? Math.max(...values) : 0 });

export interface EnduranceSummary {
  provider: ProviderName;
  model: string;
  think: ThinkLevel;
  /** Runs that were carried out (whatever the model did in them). */
  runs: number;
  /** Runs that could not be carried out (the browser or the runner failed). */
  errors: number;
  /** Runs in which every ticket ended up right. */
  completed: number;
  total: number;
  correct: Spread;
  cleanUntil: Spread;
  wrong: Spread;
  steps: Spread;
  medianSeconds: number;
  reasons: Partial<Record<EndReason, number>>;
}

function summaryOf(setting: EnduranceRecord, own: readonly EnduranceRecord[]): EnduranceSummary {
  const ran = own.filter((r) => !r.error);
  const reasons = Object.fromEntries(END_REASONS.map((reason) => [reason, ran.filter((r) => r.reason === reason).length] as const).filter(([, n]) => n > 0));
  return {
    provider: setting.provider,
    model: setting.model,
    think: thinkOf(setting),
    runs: ran.length,
    errors: own.length - ran.length,
    completed: ran.filter((r) => r.reason === 'completed').length,
    total: setting.total,
    correct: spreadOf(ran.map((r) => r.correct)),
    cleanUntil: spreadOf(ran.map((r) => r.cleanUntil)),
    wrong: spreadOf(ran.map((r) => r.wrong)),
    steps: spreadOf(ran.map((r) => r.steps)),
    medianSeconds: median(ran.map((r) => r.seconds)),
    reasons,
  };
}

/** Per model and thinking depth (off to high): how far the runs got and why they ended. */
export function summariseEndurance(records: readonly EnduranceRecord[]): EnduranceSummary[] {
  const latest = latestRuns(records);
  const models = latest.filter((r, i) => latest.findIndex((o) => sameModel(o, r)) === i);
  return models.flatMap((m) =>
    THINK_LEVELS.flatMap((think) => {
      const own = latest.filter((r) => sameModel(r, m) && thinkOf(r) === think);
      return own.length ? [summaryOf(own[0], own)] : [];
    }),
  );
}

/** Below this many runs a line shows a tendency, not a rate. */
const SMALL_SAMPLE = 5;
const spreadText = (s: Spread) => `${s.median} (${s.min}–${s.max})`;

/** The endurance summary as a Markdown table, one line per model and thinking depth. */
export function enduranceMarkdown(summary: readonly EnduranceSummary[]): string {
  if (!summary.length) return 'No runs yet.\n';
  const lines = summary.map((m) => {
    const reasons = END_REASONS.filter((reason) => m.reasons[reason]).map((reason) => `${reason} ${m.reasons[reason]}`).join(', ');
    return `| ${m.provider} | ${m.model} | ${m.think} | ${m.runs}${m.runs < SMALL_SAMPLE ? '*' : ''} | ${m.completed}/${m.runs} | ${spreadText(m.correct)} / ${m.total} | ${spreadText(m.cleanUntil)} | ${spreadText(m.wrong)} | ${spreadText(m.steps)} | ${m.medianSeconds}s | ${reasons} | ${m.errors} |`;
  });
  const head = ['| server | model | thinking | runs | all right | tickets right: median (range) / all | clean stretch from the top | wrong picks | tool calls | median time | how the runs ended | not run |', '|---|---|---|---|---|---|---|---|---|---|---|---|'];
  return `## Endurance: ${summary[0].total} tickets in one run, step limit ${ENDURANCE_STEP_LIMIT}\n\n${[...head, ...lines].join('\n')}\n\n\\* fewer than ${SMALL_SAMPLE} runs: a tendency only.\n`;
}
