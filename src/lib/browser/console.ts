/**
 * JavaScript errors and console.error/warn output of the page, captured over
 * CDP (Runtime.exceptionThrown, Runtime.consoleAPICalled, Log.entryAdded).
 * The model is told about errors that happened during its action, so a button
 * that silently throws (nothing changes on screen) is still reported as a
 * failure instead of "nothing happened". The Developer tools tab lists them under Console.
 */
import { debuggerManager } from './debugger';
import { find, policyFor, shown, type MaskContext, type Masked } from '../mask';

export interface ConsoleEntry {
  id: number;
  tabId: number;
  at: number;
  level: 'error' | 'warning';
  /** 'exception' = uncaught error / unhandled rejection, 'console' = console.error/warn, 'browser' = network/security/deprecation messages. */
  source: 'exception' | 'console' | 'browser';
  text: string;
  url?: string;
  line?: number;
  /** The text was cut at MAX_TEXT when it was recorded. */
  truncated?: boolean;
  /** Agent action that was running, if any. */
  actionLabel?: string;
}

const MAX_ENTRIES = 1000;
const MAX_SCRIPT_RUNS = 300;
const MAX_TEXT = 400;
type Listener = () => void;

export function describeRemote(o: any): string {
  if (!o) return '';
  if (o.type === 'string') return String(o.value);
  if (o.value !== undefined) return typeof o.value === 'object' ? JSON.stringify(o.value) : String(o.value);
  if (o.unserializableValue) return String(o.unserializableValue);
  if (o.description) return String(o.description);
  return o.type ?? '';
}

function firstLine(s: string) {
  return s.split('\n')[0];
}

function stripOrigin(url?: string) {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

/**
 * One entry as the model may see it: masked under the policy of the script it came from (no script
 * address: masked), a text cut at capture with its end treated as secret, then nothing else changed.
 */
export function shownConsoleLine(e: ConsoleEntry, ctx: MaskContext, pageUrl?: string): { text: Masked; place: Masked } {
  // The line belongs to the page too: raw only when the tab's site is opened up as well as the script's.
  const policy = policyFor(e.url, ctx, { alsoFrom: pageUrl ? [pageUrl] : [] });
  const text = shown('text', e.text, policy, { truncated: e.truncated });
  const place = (e.url ? ` (${stripOrigin(shown('url', e.url, policy))}${e.line ? `:${e.line}` : ''})` : '') as Masked;
  return { text: (e.truncated ? `${text}…` : text) as Masked, place };
}

export interface ScriptRun {
  id: number;
  tabId: number;
  source: 'AI' | 'manual';
  code: string;
  output?: string;
  failed?: boolean;
}

export class ConsoleLog {
  // Panel memory only. Never part of page logs, AI queries, exports or saved automation cases.
  scripts: ScriptRun[] = [];
  private scriptId = 0;

  startScript(tabId: number, source: ScriptRun['source'], expression: string) {
    const code = expression.length > 64000 ? expression.slice(0, 64000) + '…' : expression;
    const run: ScriptRun = { id: ++this.scriptId, tabId, source, code };
    this.scripts = [...this.scripts.slice(1 - MAX_SCRIPT_RUNS), run];
    this.notify();
    return (output: string, failed = false) => {
      if (!this.scripts.includes(run)) return;
      this.scripts = this.scripts.map(r => r === run ? { ...run, output, failed } : r);
      this.notify();
    };
  }

  entries: ConsoleEntry[] = [];
  private listeners = new Set<Listener>();
  private nextId = 1;
  /** The label of the action each tab runs now: calls in different workspaces overlap, so one slot would label one call's entries with another's action. */
  private actionByTab = new Map<number, string>();

  constructor() {
    debuggerManager.onEvent((tabId, method, params) => this.handle(tabId, method, params));
  }

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  /** Label of the agent action running in `tabId` (attributed to the entries of that tab); undefined when it ended. */
  setAction(tabId: number, label: string | undefined) {
    if (label === undefined) this.actionByTab.delete(tabId);
    else this.actionByTab.set(tabId, label);
  }

  clear() {
    this.scripts = [];
    this.entries = [];
    this.notify();
  }

  /** Entries of a tab recorded at or after `since`. */
  since(tabId: number, since: number) {
    return this.entries.filter((e) => e.tabId === tabId && e.at >= since);
  }

  /** Masked entries of a tab with optional level, substring (searched in the masked text) and count cap. */
  query(tabId: number, opts: { level?: 'all' | 'error' | 'warning'; query?: string; limit?: number; pageUrl?: string }, ctx: MaskContext): { entries: (ConsoleEntry & { shown: { text: Masked; place: Masked } })[]; total: number } {
    const level = opts.level ?? 'all';
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
    const matched = this.entries
      .filter((e) => e.tabId === tabId && (level === 'all' || e.level === level))
      .map((e) => ({ ...e, shown: shownConsoleLine(e, ctx, opts.pageUrl) }))
      .filter((e) => find(e.shown.text, opts.query ?? '') || find(e.shown.place, opts.query ?? ''));
    return { entries: matched.slice(-limit), total: matched.length };
  }

  /** Formats queried entries for the model with a total character cap. */
  formatQuery(tabId: number, opts: { level?: 'all' | 'error' | 'warning'; query?: string; limit?: number; pageUrl?: string }, ctx: MaskContext, maxChars = 6000): string {
    const { entries, total } = this.query(tabId, opts, ctx);
    if (!entries.length) return 'No matching console entries recorded for this tab.';
    const lines: string[] = [];
    let chars = 0;
    for (const e of entries) {
      const line = `[${e.level}/${e.source}] ${e.shown.text}${e.shown.place}`;
      if (chars + line.length + 1 > maxChars) {
        lines.push('…(truncated)');
        break;
      }
      lines.push(line);
      chars += line.length + 1;
    }
    const header = total > entries.length ? `Showing latest ${entries.length} of ${total} matching console entries:` : `Console entries (${entries.length}):`;
    return `${header}\n${lines.join('\n')}`;
  }

  /**
   * Short text for the model about errors during an action. Identical
   * messages are collapsed; warnings are only mentioned when there are no errors.
   */
  summarize(tabId: number, since: number, ctx: MaskContext, limit = 4, pageUrl?: string): string {
    const list = this.since(tabId, since);
    const errors = list.filter((e) => e.level === 'error');
    const pick = errors.length ? errors : list;
    if (!pick.length) return '';
    const counts = new Map<string, number>();
    for (const e of pick) {
      const line = shownConsoleLine(e, ctx, pageUrl);
      const key = `${line.text}${line.place}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const lines = [...counts.entries()].slice(0, limit).map(([k, n]) => `- ${k}${n > 1 ? ` ×${n}` : ''}`);
    if (counts.size > limit) lines.push(`(+${counts.size - limit} more)`);
    const head = errors.length
      ? 'JavaScript errors on the page during this action (the page may have failed silently; consider this when judging the result):'
      : 'Console warnings on the page during this action:';
    return `${head}\n${lines.join('\n')}`;
  }

  private add(e: Omit<ConsoleEntry, 'id' | 'at' | 'actionLabel'>) {
    const text = e.text.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const cutAtCapture = text.length > MAX_TEXT;
    this.entries.push({ ...e, text: cutAtCapture ? text.slice(0, MAX_TEXT - 1) : text, ...(cutAtCapture ? { truncated: true } : {}), id: this.nextId++, at: Date.now(), actionLabel: this.actionByTab.get(e.tabId) });
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    this.notify();
  }

  private notify() {
    for (const l of this.listeners) l();
  }

  private handle(tabId: number, method: string, p: any) {
    switch (method) {
      case 'Runtime.exceptionThrown': {
        const d = p?.exceptionDetails ?? {};
        const desc: string = d.exception?.description || d.text || 'Uncaught exception';
        const text = firstLine(desc).replace(/^Uncaught\s+/, '');
        const top = d.stackTrace?.callFrames?.[0];
        this.add({
          tabId,
          level: 'error',
          source: 'exception',
          text: /^Uncaught/i.test(desc) || d.text === 'Uncaught' ? `Uncaught ${text}` : text,
          url: d.url || top?.url,
          line: typeof d.lineNumber === 'number' ? d.lineNumber + 1 : top ? top.lineNumber + 1 : undefined,
        });
        break;
      }
      case 'Runtime.consoleAPICalled': {
        const type = String(p?.type ?? '');
        if (type !== 'error' && type !== 'warning' && type !== 'assert') return;
        const top = p.stackTrace?.callFrames?.[0];
        this.add({
          tabId,
          level: type === 'warning' ? 'warning' : 'error',
          source: 'console',
          text: `console.${type === 'assert' ? 'assert' : type}: ${(p.args ?? []).map(describeRemote).join(' ')}`,
          url: top?.url,
          line: top ? top.lineNumber + 1 : undefined,
        });
        break;
      }
      case 'Log.entryAdded': {
        const e = p?.entry ?? {};
        if (e.level !== 'error' && e.level !== 'warning') return;
        // Network failures already show in the network log; keep the rest (security, deprecation, violations…).
        if (e.source === 'network') return;
        this.add({ tabId, level: e.level, source: 'browser', text: `${e.source}: ${e.text ?? ''}`, url: e.url, line: e.lineNumber != null ? e.lineNumber + 1 : undefined });
        break;
      }
    }
  }
}

export const consoleLog = new ConsoleLog();
