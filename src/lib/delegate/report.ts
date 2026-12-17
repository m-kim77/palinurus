/**
 * The error report for a stuck run (§4.8). Nothing is ever sent by the extension: the report is shown
 * first and the user opens a prefilled GitHub issue (or copies the text) themselves.
 *
 * Redacted by construction: the report is built only from fields that are allowed (versions, kinds,
 * a closed category, tool names Palinurus offered, step numbers, whether a call worked, the model's
 * name) and from error codes. No free text of the model's or the page's goes in: the model's `note`,
 * the wording of `needed` and the names of unoffered tools are not inputs at all (they stay in
 * LocalOnlyNotes, for the panel), and an error line is a fixed code or is left out and counted.
 */
import { BLOCKED_KINDS, NEEDED_CATEGORIES, categoryLabel, diagRunOf, type BlockedBy, type Diagnosis, type BlockedKind, type DiagRun, type DiagStep, type Evidence, type NeededCategory } from './diagnose';
import { errorLine } from './errors';
import { cut, offeredSet, safeLabel, safeToolName, safeVersion, scrubValues, wellFormed } from './sanitize';
import type { DelegateOutcome, DelegateReason, DelegateRecord } from './types';

export const ISSUE_NEW_URL = 'https://github.com/m-kim77/palinurus/issues/new';
export const ISSUE_TEMPLATE = 'stuck-report.yml';
export const ISSUE_LABEL = 'stuck-report';
/**
 * Longest prefilled link, in characters, that is opened as it is. GitHub refuses a request line of about
 * 8 KB, and a link also passes through the browser and the extension; 6000 leaves room for both.
 */
export const ISSUE_URL_MAX_CHARS = 6000;

// Typed as records over the delegate types, so a new reason or outcome there fails to compile here.
const REASONS: Record<DelegateReason, true> = { answer: true, 'max-steps': true, repeating: true, aborted: true, error: true, declined: true, 'needs-user': true, timeout: true };
const OUTCOMES: Record<DelegateOutcome, true> = { complete: true, partial: true, failed: true, unverified: true };
const PROVIDER_NAMES: Record<string, string> = { ollama: 'Ollama', openai: 'OpenAI-compatible', anthropic: 'Anthropic' };

const known = <T extends string>(set: Record<T, true>, v: unknown): T | null => (typeof v === 'string' && Object.hasOwn(set, v) ? (v as T) : null);
const kindOf = (v: unknown): BlockedKind => ((BLOCKED_KINDS as readonly unknown[]).includes(v) ? (v as BlockedKind) : 'unknown');
const categoryOf = (v: unknown): NeededCategory | null => ((NEEDED_CATEGORIES as readonly unknown[]).includes(v) ? (v as NeededCategory) : null);
const posInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 1_000_000 ? v : null);

const TOOL_LIST_MAX = 80;
const CONTEXT_STEPS = 2;
const TAIL_STEPS = 6;

export interface ReportInput {
  /** The extension's version. */
  version: string;
  connection: {
    /** ollama | openai | anthropic. */
    kind: string;
    /** A model on this computer or network, not an API provider. */
    local: boolean;
    /** The model's name; never the address or key. */
    model: string;
  };
  run: DiagRun;
  blockedBy: BlockedBy;
  /** Values that must not show up anywhere: the instruction, the answer, typed values, the connection's address and key, page URLs. */
  scrub?: readonly string[];
}

export interface Report {
  kind: BlockedKind;
  /** "[missing-tool] save file". */
  title: string;
  /** Markdown the user can read and edit before sending. */
  body: string;
}

interface Parts {
  kind: BlockedKind;
  version: string;
  connection: string;
  ended: string;
  needed: NeededCategory | null;
  where: number | null;
  tools: string[];
  evidence: string[];
  around: string[];
  /** Failed calls whose error text was left out, counted once each. */
  leftOut: number;
}

const OMITTED = 'error text left out';

function partsOf(input: ReportInput): Parts {
  const offered = offeredSet(input.run.offeredTools);
  const name = (t: unknown) => safeToolName(t, offered);
  const dropped = new Set<number>();
  const line = (n: number, text: string | undefined): string => {
    const shown = errorLine(text);
    if (shown == null) dropped.add(n);
    return shown ?? `(${OMITTED})`;
  };

  const kind = kindOf(input.blockedBy?.kind);
  const where = posInt(input.blockedBy?.where);
  const kindName = input.connection?.kind;
  const provider = typeof kindName === 'string' && Object.hasOwn(PROVIDER_NAMES, kindName) ? PROVIDER_NAMES[kindName] : 'unknown provider';
  const model = scrubValues(safeLabel(input.connection?.model), input.scrub ?? []);

  const steps = input.run.steps;
  const around: DiagStep[] = where != null ? steps.filter((s) => Math.abs(s.n - where) <= CONTEXT_STEPS) : steps.slice(-TAIL_STEPS);
  const stepLine = (s: DiagStep): string => {
    const n = posInt(s.n) ?? 0;
    const state = s.ok === undefined ? 'no result' : s.ok ? 'ok' : `FAILED: ${line(n, s.error)}`;
    return `- ${n}. \`${name(s.tool)}\` → ${state}`;
  };
  const evidenceLine = (e: Evidence): string | null => {
    const n = posInt(e?.n);
    if (n == null) return null;
    const tool = `\`${name(e.tool)}\``;
    switch (e.type) {
      case 'failed-call':
        return `- step ${n}: ${tool} failed: ${line(n, e.text ?? undefined)}`;
      case 'repeated':
        return `- step ${n}: ${tool} repeated ${posInt(e.count) ?? 'several'} times in a row`;
      case 'unoffered-tool':
        return `- step ${n}: ${tool} is not in the offered tools`;
      default:
        return null;
    }
  };

  const reason = known(REASONS, input.run.reason) ?? 'unknown';
  const outcome = known(OUTCOMES, input.run.outcome);
  const parts: Parts = {
    kind,
    version: safeVersion(input.version),
    connection: `${input.connection?.local ? 'local' : 'API'} · ${provider} · ${model}`,
    ended: `${reason}${outcome ? `, outcome ${outcome}` : ''}`,
    needed: kind === 'missing-tool' ? categoryOf(input.blockedBy?.needed) : null,
    where,
    tools: [...offered].slice(0, TOOL_LIST_MAX),
    evidence: (input.blockedBy?.evidence ?? []).map(evidenceLine).filter((l): l is string => l != null),
    around: around.map(stepLine),
    leftOut: 0,
  };
  parts.leftOut = dropped.size;
  return parts;
}

const HEADER = 'Palinurus stuck report. Nothing was sent: you read this first and decide whether to post it.';

function factsOf(p: Parts): string[] {
  return [
    `- Version: ${p.version}`,
    `- Connection: ${p.connection}`,
    `- Ended: ${p.ended}`,
    `- Blocked by: ${p.kind}`,
    ...(p.needed ? [`- Needed: ${categoryLabel(p.needed)}`] : []),
    ...(p.where != null ? [`- Stuck at step: ${p.where}`] : []),
  ];
}

function bodyOf(p: Parts): string {
  return [
    HEADER,
    '',
    ...factsOf(p),
    '',
    `Offered tools (${p.tools.length}): ${p.tools.join(', ') || '(none)'}`,
    ...(p.evidence.length ? ['', 'What the record shows:', ...p.evidence] : []),
    ...(p.around.length ? ['', p.where != null ? `Calls around step ${p.where}:` : 'The latest calls:', ...p.around] : []),
    ...(p.leftOut ? ['', `+${p.leftOut} error line${p.leftOut === 1 ? '' : 's'} left out`] : []),
  ].join('\n');
}

const titleOf = (p: Parts): string => `[${p.kind}] ${p.needed ? categoryLabel(p.needed) : 'stuck run'}`;

/** The report: title and Markdown body, only from allowed fields. */
export function buildReport(input: ReportInput): Report {
  const p = partsOf(input);
  return { kind: p.kind, title: titleOf(p), body: bodyOf(p) };
}

const enc = (s: string) => encodeURIComponent(wellFormed(s));

/**
 * The labels only take effect when the person opening the issue may triage; for anyone else GitHub drops
 * them silently, so the maintainers label by the `kind` field.
 */
export function issueUrl(title: string, kind: BlockedKind, body: string): string {
  const q = [`template=${ISSUE_TEMPLATE}`, `title=${enc(title)}`, `labels=${enc(`${ISSUE_LABEL},stuck:${kind}`)}`, `kind=${enc(kind)}`, `report=${enc(body)}`];
  return `${ISSUE_NEW_URL}?${q.join('&')}`;
}

export interface IssueLink {
  url: string;
  /** The full text, for the copy button; also what the user pastes when `summarised`. */
  fullText: string;
  /** The link carries only a summary: the user must paste the full text in the issue. */
  summarised: boolean;
}

export const PASTE_NOTICE = 'The full report was too long for a link. It was copied: paste it here, below this line.';

/**
 * The prefilled GitHub issue address for a report. Over `maxChars` the link carries a summary and a
 * request to paste the full text (it cannot make the browser send the text itself).
 */
export function buildIssueLink(report: Report, maxChars: number = ISSUE_URL_MAX_CHARS): IssueLink {
  const fullText = wellFormed(report.body);
  const title = cut(report.title, 120);
  const whole = issueUrl(title, report.kind, fullText);
  if (whole.length <= maxChars) return { url: whole, fullText, summarised: false };
  // The summary is the facts block: header, blank, then the lines up to the next blank line.
  const lines = fullText.split('\n');
  const end = lines.indexOf('', 2);
  const summary = [...lines.slice(0, end < 0 ? lines.length : end), '', PASTE_NOTICE].join('\n');
  const url = issueUrl(title, report.kind, summary);
  if (url.length <= maxChars) return { url, fullText, summarised: true };
  const minimal = issueUrl(`[${report.kind}] stuck run`, report.kind, [HEADER, '', PASTE_NOTICE].join('\n'));
  return { url: minimal, fullText, summarised: true };
}

/**
 * The report of a finished delegated run. Only the diagnosis's `blockedBy` goes in (never its `local` notes);
 * the run's task and answer are given as values the report must never show, as a last guard.
 */
export function reportOfRun(r: DelegateRecord, diagnosis: Pick<Diagnosis, 'blockedBy'>, version: string): Report {
  return buildReport({
    version,
    connection: { kind: r.model.kind, local: r.model.local === true, model: r.model.model },
    run: diagRunOf(r),
    blockedBy: diagnosis.blockedBy,
    scrub: [r.task, ...(r.answer ? [r.answer] : [])].filter((v) => v.length > 0),
  });
}
