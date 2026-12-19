import type { StepStatus } from '../../lib/agent/agent';
import { toMarkdownTable, type TableData } from '../../lib/agent/table';
import { maskSecrets, toPlaywright, type ScriptCase, type Step } from '../../lib/agent/steps';
import { t } from '../../lib/i18n';

export type UIItem =
  | { id: number; kind: 'user'; text: string; attachments: string[]; /** How many of the attachments were pictures: the pictures are not saved, the bubble says so after a reload. */ photoCount?: number; url?: string; tab?: string; historyIndex?: number }
  | { id: number; kind: 'assistant'; text: string; reasoning?: string; streaming?: boolean; runId?: string; rating?: 'up' | 'down'; model?: AnswerModel; stats?: AnswerStats }
  | { id: number; kind: 'tool'; label: string; status: 'running' | 'ok' | 'error'; detail?: string; ms?: number; llmMs?: number; step?: Step; steps?: Step[]; sources?: Source[] }
  | { id: number; kind: 'error'; text: string }
  | { id: number; kind: 'info'; text: string }
  /** The model changed here (session-screen §7): what follows was answered by `model`, which took over the chat so far. */
  | { id: number; kind: 'divider'; model: AnswerModel }
  /** An instruction sent while a run was going (session-screen §4.1): pending until the run takes it up. */
  | { id: number; kind: 'guidance'; mode: GuidanceMode; text: string; state: GuidanceState }
  | { id: number; kind: 'plan'; steps: { text: string; status: StepStatus; note?: string }[] }
  | ({ id: number; kind: 'table' } & TableData);

/** Who answered: the connection's name and model, and whether it runs on this computer (a local server) or is an API. */
export interface AnswerModel {
  name: string;
  model: string;
  local: boolean;
}

/** What one answer (a whole run) used: the chat's own per-answer statistics (session-screen §5.2). Counts only. */
export interface AnswerStats {
  promptTokens: number;
  outputTokens: number;
  /** The output count is an estimate (the server did not say). */
  estimated?: boolean;
  tokPerSec?: number;
}

export type GuidanceMode = 'add' | 'change';
/** pending: not taken up yet; applied: the run took it up; discarded: the run ended or the plan changed first, so it was not delivered. */
export type GuidanceState = 'pending' | 'applied' | 'discarded';

export type Source = { title: string; url: string; date?: string };

/** The divider's line where the model changed (session-screen §7). */
export const dividerText = (m: AnswerModel): string => t(`여기부터 ${m.name} · ${m.model} · 앞 대화를 이어받음`, `From here: ${m.name} · ${m.model} · continues the chat so far`);

/** The actions a tool item recorded: a batch's steps, or one call's step. */
export function toolSteps(it: Extract<UIItem, { kind: 'tool' }>): Step[] {
  return it.steps ?? (it.step ? [it.step] : []);
}

/** Each user request as one Playwright test made of the browser actions that followed it. */
export function chatToPlaywright(items: UIItem[], model?: string, secrets: Iterable<string> = []): string {
  const cases: ScriptCase[] = [];
  for (const it of items) {
    if (it.kind === 'user') cases.push({ title: it.text.split('\n')[0].slice(0, 80), text: it.text, status: '', verdict: '', startUrl: it.url, startTab: it.tab, steps: [] });
    else if (it.kind === 'tool' && cases.length) cases[cases.length - 1].steps.push(...toolSteps(it));
  }
  // Values typed into password-like fields stay out of the file, also where the request itself names them.
  return maskSecrets(toPlaywright(cases, { model: model ?? '', startedAt: Date.now() }), secrets);
}

export function downloadText(name: string, data: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** The conversation as Markdown (what the user saw, not the raw model history). */
export function chatToMarkdown(items: UIItem[], model?: string, secrets: Iterable<string> = []): string {
  const out = [t('# Palinurus 대화', '# Palinurus chat'), '', `- ${new Date().toLocaleString()}${model ? ` · ${model}` : ''}`, ''];
  for (const it of items) {
    switch (it.kind) {
      case 'user':
        out.push(`**${t('사용자', 'User')}:** ${it.text}${it.attachments.length ? ` (${t('첨부', 'attachments')}: ${it.attachments.join(', ')})` : ''}`, '');
        break;
      case 'assistant':
        if (!it.streaming) out.push(`**AI:** ${it.text}`, '');
        break;
      case 'tool':
        out.push(`- ${it.status === 'error' ? '✕' : '✓'} ${it.label}${it.ms != null ? ` (${(it.ms / 1000).toFixed(1)}s)` : ''}`);
        for (const src of it.sources ?? []) out.push(`  - [${src.title.replace(/[[\]]/g, '')}](${src.url})`);
        break;
      case 'table':
        out.push('', toMarkdownTable(it), '');
        break;
      case 'error':
        out.push(`> ${t('오류', 'Error')}: ${it.text}`, '');
        break;
      case 'info':
        out.push(`_${it.text}_`, '');
        break;
      case 'divider':
        out.push(`_${dividerText(it.model)}_`, '');
        break;
      case 'guidance':
        out.push(`**${t('사용자', 'User')} (${it.mode === 'change' ? t('남은 작업 변경', 'change the rest') : t('지시 추가', 'added instruction')}):** ${it.text}`, '');
        break;
      case 'plan':
        out.push(`**${t('계획', 'Plan')}:**`, '');
        it.steps.forEach((st, i) => {
          out.push(`${i + 1}. ${st.status === 'done' ? '✓' : st.status === 'failed' ? '✕' : '○'} ${st.text}${st.note ? ` — ${st.note}` : ''}`);
        });
        out.push('');
        break;
    }
  }
  return maskSecrets(out.join('\n'), secrets);
}
