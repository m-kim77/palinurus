/** What the "Storage" list in Settings shows for automation runs: one item per run, one more for its screenshots. */
import type { AutomationStore, RunRef, SuiteRun } from './agent/suites';
import { t } from './i18n';

export type StorageKind = 'chat' | 'run' | 'shots' | 'requests';

export interface StorageItem {
  /** Unique in the list. */
  key: string;
  kind: StorageKind;
  label: string;
  /** When it was made, for sorting and display. */
  at: number;
  bytes: number;
  /** The run an automation item belongs to. */
  ref?: RunRef;
  /** The stored id of a chat or a saved set of requests. */
  id?: string;
}

const encoder = new TextEncoder();
export function jsonBytes(v: unknown): number {
  return encoder.encode(JSON.stringify(v)).length;
}

export function formatStorageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function runItems(suiteId: string, suiteName: string, run: SuiteRun): StorageItem[] {
  const ref = { suiteId, startedAt: run.meta.startedAt };
  const passed = run.results.filter((r) => r.status === 'pass').length;
  const shots = run.results.filter((r) => r.screenshot);
  const shotBytes = shots.reduce((n, r) => n + (r.screenshot?.length ?? 0), 0);
  const key = `${suiteId}:${run.meta.startedAt}`;
  return [
    { key: `run:${key}`, kind: 'run', label: t(`${suiteName} · ${passed}/${run.results.length} 통과`, `${suiteName} · ${passed}/${run.results.length} passed`), at: run.meta.startedAt, bytes: jsonBytes(run), ref },
    ...(shots.length ? [{ key: `shots:${key}`, kind: 'shots' as const, label: t(`${suiteName} · 화면 ${shots.length}장`, `${suiteName} · ${shots.length} screenshot${shots.length === 1 ? '' : 's'}`), at: run.meta.startedAt, bytes: shotBytes, ref }] : []),
  ];
}

/** Every finished run in the store, newest first within a suite, each followed by its screenshots. */
export function runStorageItems(store: AutomationStore): StorageItem[] {
  return store.suites.flatMap((s) => (s.history ?? []).flatMap((run) => runItems(s.id, s.name, run)));
}
