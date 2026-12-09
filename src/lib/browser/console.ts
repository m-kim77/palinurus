/**
 * JavaScript errors and console.error/warn output of the page, captured over
 * CDP (Runtime.exceptionThrown, Runtime.consoleAPICalled, Log.entryAdded).
 * The model is told about errors that happened during its action, so a button
 * that silently throws (nothing changes on screen) is still reported as a
 * failure instead of "nothing happened". The Developer tools tab lists them under Console.
 */
import { debuggerManager } from './debugger';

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
  /** Agent action that was running, if any. */
  actionLabel?: string;
}

const MAX_ENTRIES = 1000;
const MAX_TEXT = 400;
type Listener = () => void;

function describeRemote(o: any): string {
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

export class ConsoleLog {
  entries: ConsoleEntry[] = [];
  private listeners = new Set<Listener>();
  private nextId = 1;
  private currentAction: string | undefined;

  constructor() {
    debuggerManager.onEvent((tabId, method, params) => this.handle(tabId, method, params));
  }

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  /** Label of the agent action currently running (attributed to new entries). */
  setAction(label: string | undefined) {
    this.currentAction = label;
  }

  clear() {
    this.entries = [];
    this.notify();
  }

  /** Entries of a tab recorded at or after `since`. */
  since(tabId: number, since: number) {
    return this.entries.filter((e) => e.tabId === tabId && e.at >= since);
  }

  /** Queries buffered console/error entries of a tab with optional level, substring and count cap. */
  query(tabId: number, opts: { level?: 'all' | 'error' | 'warning'; query?: string; limit?: number } = {}): { entries: ConsoleEntry[]; total: number } {
    const level = opts.level ?? 'all';
    const q = (opts.query ?? '').trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
    const matched = this.entries.filter((e) => {
      if (e.tabId !== tabId) return false;
      if (level !== 'all' && e.level !== level) return false;
      if (q && !e.text.toLowerCase().includes(q) && !(e.url ?? '').toLowerCase().includes(q)) return false;
      return true;
    });
    return { entries: matched.slice(-limit), total: matched.length };
  }

  /** Formats queried entries for the model with a total character cap. */
  formatQuery(tabId: number, opts: { level?: 'all' | 'error' | 'warning'; query?: string; limit?: number } = {}, maxChars = 6000): string {
    const { entries, total } = this.query(tabId, opts);
    if (!entries.length) return 'No matching console entries recorded for this tab.';
    const lines: string[] = [];
    let chars = 0;
    for (const e of entries) {
      const loc = e.url ? ` (${stripOrigin(e.url)}${e.line ? `:${e.line}` : ''})` : '';
      const line = `[${e.level}/${e.source}] ${e.text}${loc}`;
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
  summarize(tabId: number, since: number, limit = 4): string {
    const list = this.since(tabId, since);
    const errors = list.filter((e) => e.level === 'error');
    const pick = errors.length ? errors : list;
    if (!pick.length) return '';
    const counts = new Map<string, number>();
    for (const e of pick) {
      const key = `${e.text}${e.url ? ` (${stripOrigin(e.url)}${e.line ? `:${e.line}` : ''})` : ''}`;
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
    this.entries.push({ ...e, text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + '…' : text, id: this.nextId++, at: Date.now(), actionLabel: this.currentAction });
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
