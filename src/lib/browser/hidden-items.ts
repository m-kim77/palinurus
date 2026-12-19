/**
 * What the user is told about form controls a person cannot see: the latest finding of each tab the
 * AI reads, and which of them the user already dismissed (in memory only: a dismissal is for one
 * tab + page + set of items, so a different set on the same page shows again). Pure state, no UI.
 */
import type { HiddenItem } from './injected-snapshot';

export interface HiddenSeen {
  url: string;
  title: string;
  items?: HiddenItem[];
  /** Hidden controls beyond the listed ones. */
  more?: number;
}

export interface HiddenFinding {
  tabId: number;
  /** The site as the extension read it from the tab's address. */
  origin: string;
  title: string;
  /** origin + path of the page. */
  page: string;
  items: readonly HiddenItem[];
  more: number;
  /** Tab + page + set: what a dismissal is bound to. */
  key: string;
}

type Listener = () => void;

const parsed = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

/** origin + path; '' when the address is not one. */
export function pageOf(url: string): string {
  const u = parsed(url);
  return u && u.origin !== 'null' ? u.origin + u.pathname : '';
}

/** What the items say, not where they sit: refs and rects change between snapshots of the same page. */
export function itemSetKey(items: readonly HiddenItem[], more: number): string {
  const lines = items.map((i) => [i.role, i.name, i.label, i.value ?? '', i.reason, i.nearText].join('\u241f'));
  return [...lines.sort(), `+${more}`].join('\u241e');
}

let findings: ReadonlyMap<number, HiddenFinding> = new Map();
let dismissed: ReadonlySet<string> = new Set();
const listeners = new Set<Listener>();

const shownKeys = (): string => [...findings.values()].filter((f) => !dismissed.has(f.key)).map((f) => f.tabId + f.key).join('\n');

function change(next: () => void): void {
  const before = shownKeys();
  next();
  if (shownKeys() !== before) for (const l of [...listeners]) l();
}

function toFinding(tabId: number, seen: HiddenSeen): HiddenFinding | undefined {
  const page = pageOf(seen.url);
  if (!page || !seen.items?.length) return undefined;
  const more = seen.more ?? 0;
  return { tabId, origin: new URL(seen.url).origin, title: seen.title, page, items: seen.items, more, key: `${tabId}|${page}|${itemSetKey(seen.items, more)}` };
}

export const hiddenItems = {
  /** The newest snapshot of a tab: its finding replaces the old one; none takes it away. */
  publish(tabId: number, seen: HiddenSeen): void {
    change(() => {
      const next = new Map(findings);
      const finding = toFinding(tabId, seen);
      if (finding) next.set(tabId, finding);
      else next.delete(tabId);
      findings = next;
    });
  },

  /** The tab navigated or closed. */
  clear(tabId: number): void {
    change(() => {
      const next = new Map(findings);
      next.delete(tabId);
      findings = next;
    });
  },

  /** "Dismiss": this tab + page + set stays hidden. */
  dismiss(tabId: number): void {
    const finding = findings.get(tabId);
    if (!finding) return;
    change(() => {
      dismissed = new Set(dismissed).add(finding.key);
    });
  },

  /** The cards to show now. */
  visible(): readonly HiddenFinding[] {
    return [...findings.values()].filter((f) => !dismissed.has(f.key));
  },

  get(tabId: number): HiddenFinding | undefined {
    return findings.get(tabId);
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  reset(): void {
    findings = new Map();
    dismissed = new Set();
    listeners.clear();
  },
};
