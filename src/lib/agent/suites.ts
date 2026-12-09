import { t } from '../i18n';
import type { CaseResult } from './batch';

export type ResetMode = 'none' | 'clear-site-data' | 'setup-once';

export interface RunMeta {
  model: string;
  url?: string;
  startedAt: number;
}

export interface SuiteRun {
  meta: RunMeta;
  results: CaseResult[];
}

export interface AutomationSuite {
  id: string;
  name: string;
  text: string;
  startUrl: string;
  useStartUrl: boolean;
  stopOnFail: boolean;
  resetMode: ResetMode;
  setupCase: string;
  results?: CaseResult[];
  meta?: RunMeta;
  /** Finished runs for this suite, newest first. */
  history?: SuiteRun[];
}

export interface AutomationStore {
  suites: AutomationSuite[];
  activeSuiteId: string;
  /** Top-level mirror of the active suite's basic fields for backwards compatibility with older exports/readers. */
  text?: string;
  startUrl?: string;
  useStartUrl?: boolean;
}

const VALID_RESET_MODES: ResetMode[] = ['none', 'clear-site-data', 'setup-once'];

function isResetMode(v: unknown): v is ResetMode {
  return typeof v === 'string' && VALID_RESET_MODES.includes(v as ResetMode);
}

function makeId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `suite-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function defaultSuiteName(): string {
  return t('기본 스위트', 'Default suite');
}

export function normalizeSuite(raw: unknown, fallbackIndex = 0): AutomationSuite | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : fallbackIndex === 0 ? 'default' : makeId();
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : fallbackIndex === 0 ? defaultSuiteName() : `${t('스위트', 'Suite')} ${fallbackIndex + 1}`;
  const text = typeof r.text === 'string' ? r.text : '';
  const startUrl = typeof r.startUrl === 'string' ? r.startUrl : '';
  const useStartUrl = !!r.useStartUrl;
  const stopOnFail = !!r.stopOnFail;
  const resetMode: ResetMode = isResetMode(r.resetMode) ? r.resetMode : 'none';
  const setupCase = typeof r.setupCase === 'string' ? r.setupCase : '';
  const results = Array.isArray(r.results) ? (r.results as CaseResult[]) : undefined;
  const meta = r.meta && typeof r.meta === 'object' ? (r.meta as RunMeta) : undefined;
  const history = Array.isArray(r.history) ? (r.history as SuiteRun[]) : undefined;
  return {
    id,
    name,
    text,
    startUrl,
    useStartUrl,
    stopOnFail,
    resetMode,
    setupCase,
    ...(results ? { results } : {}),
    ...(meta ? { meta } : {}),
    ...(history ? { history } : {}),
  };
}

/** Keeps top-level legacy mirrors synced with the active suite. */
export function withMirrors(store: AutomationStore): AutomationStore {
  const active = getActiveSuite(store);
  return {
    suites: store.suites,
    activeSuiteId: active.id,
    text: active.text,
    startUrl: active.startUrl,
    useStartUrl: active.useStartUrl,
  };
}

/**
 * Migrates raw chrome.storage.local['automation'] (either empty, legacy single-suite Stored,
 * or modern multi-suite AutomationStore) into a valid AutomationStore with at least one suite.
 */
export function migrateAutomationStore(raw: unknown): AutomationStore {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.suites) && obj.suites.length > 0) {
      const seen = new Set<string>();
      const suites: AutomationSuite[] = [];
      for (let i = 0; i < obj.suites.length; i++) {
        const s = normalizeSuite(obj.suites[i], i);
        if (!s) continue;
        const id = seen.has(s.id) ? makeId() : s.id;
        seen.add(id);
        suites.push({ ...s, id });
      }
      if (suites.length > 0) {
        const activeSuiteId = typeof obj.activeSuiteId === 'string' && suites.some((s) => s.id === obj.activeSuiteId)
          ? obj.activeSuiteId
          : suites[0].id;
        return withMirrors({ suites, activeSuiteId });
      }
    }
    // Legacy single-suite format: { text, startUrl, useStartUrl, stopOnFail, results, meta, history }
    const migrated = normalizeSuite({ ...obj, id: 'default', name: defaultSuiteName() }, 0)!;
    return withMirrors({ suites: [migrated], activeSuiteId: migrated.id });
  }
  const initial: AutomationSuite = {
    id: 'default',
    name: defaultSuiteName(),
    text: '',
    startUrl: '',
    useStartUrl: false,
    stopOnFail: false,
    resetMode: 'none',
    setupCase: '',
  };
  return withMirrors({ suites: [initial], activeSuiteId: initial.id });
}

export function getActiveSuite(store: AutomationStore): AutomationSuite {
  return store.suites.find((s) => s.id === store.activeSuiteId) ?? store.suites[0];
}

export function selectSuite(store: AutomationStore, id: string): AutomationStore {
  if (!store.suites.some((s) => s.id === id)) return store;
  return withMirrors({ ...store, activeSuiteId: id });
}

export function createSuite(store: AutomationStore, name?: string): AutomationStore {
  const n = name?.trim() || `${t('새 스위트', 'New suite')} ${store.suites.length + 1}`;
  const suite: AutomationSuite = {
    id: makeId(),
    name: n,
    text: '',
    startUrl: '',
    useStartUrl: false,
    stopOnFail: false,
    resetMode: 'none',
    setupCase: '',
  };
  return withMirrors({ suites: [...store.suites, suite], activeSuiteId: suite.id });
}

export function renameSuite(store: AutomationStore, id: string, name: string): AutomationStore {
  const trimmed = name.trim();
  if (!trimmed) return store;
  return withMirrors({
    ...store,
    suites: store.suites.map((s) => (s.id === id ? { ...s, name: trimmed } : s)),
  });
}

export function duplicateSuite(store: AutomationStore, id: string): AutomationStore {
  const src = store.suites.find((s) => s.id === id);
  if (!src) return store;
  const copy: AutomationSuite = {
    id: makeId(),
    name: `${src.name} (${t('복사본', 'copy')})`,
    text: src.text,
    startUrl: src.startUrl,
    useStartUrl: src.useStartUrl,
    stopOnFail: src.stopOnFail,
    resetMode: src.resetMode,
    setupCase: src.setupCase,
  };
  const idx = store.suites.findIndex((s) => s.id === id);
  const suites = [...store.suites.slice(0, idx + 1), copy, ...store.suites.slice(idx + 1)];
  return withMirrors({ suites, activeSuiteId: copy.id });
}

export function deleteSuite(store: AutomationStore, id: string): AutomationStore {
  if (store.suites.length <= 1) return store;
  const idx = store.suites.findIndex((s) => s.id === id);
  if (idx < 0) return store;
  const suites = store.suites.filter((s) => s.id !== id);
  const activeSuiteId = store.activeSuiteId === id ? suites[Math.max(0, idx - 1)].id : store.activeSuiteId;
  return withMirrors({ suites, activeSuiteId });
}

export function updateSuite(store: AutomationStore, id: string, patch: Partial<AutomationSuite>): AutomationStore {
  return withMirrors({
    ...store,
    suites: store.suites.map((s) => (s.id === id ? { ...s, ...patch, id: s.id } : s)),
  });
}

/** One finished run of a suite: runs are told apart by when they started. */
export interface RunRef {
  suiteId: string;
  startedAt: number;
}

function refersTo(refs: RunRef[], suiteId: string, startedAt: number | undefined): boolean {
  return startedAt != null && refs.some((r) => r.suiteId === suiteId && r.startedAt === startedAt);
}

/** The store without the named runs. Results on screen go too when they are one of those runs. */
export function deleteRuns(store: AutomationStore, refs: RunRef[]): AutomationStore {
  const suites = store.suites.map((s) => {
    const history = s.history?.filter((h) => !refersTo(refs, s.id, h.meta.startedAt));
    const onScreen = refersTo(refs, s.id, s.meta?.startedAt);
    if (!onScreen && history?.length === s.history?.length) return s;
    const { results, meta, ...rest } = s;
    return { ...rest, ...(onScreen ? {} : { results, meta }), history };
  });
  return withMirrors({ ...store, suites });
}

/** The store with the screenshots of the named runs dropped; verdicts and evidence text stay. */
export function stripRunScreenshots(store: AutomationStore, refs: RunRef[]): AutomationStore {
  const strip = (results: CaseResult[]): CaseResult[] => results.map(({ screenshot: _dropped, ...r }) => r);
  const suites = store.suites.map((s) => {
    const named = (startedAt: number | undefined) => refersTo(refs, s.id, startedAt);
    if (!named(s.meta?.startedAt) && !s.history?.some((h) => named(h.meta.startedAt))) return s;
    return {
      ...s,
      results: s.results && named(s.meta?.startedAt) ? strip(s.results) : s.results,
      history: s.history?.map((h) => (named(h.meta.startedAt) ? { ...h, results: strip(h.results) } : h)),
    };
  });
  return withMirrors({ ...store, suites });
}

/** Strips runtime results/screenshots/history for JSON settings backup export. */
export function sanitizeSuitesForBackup(suites: AutomationSuite[]): Omit<AutomationSuite, 'results' | 'meta' | 'history'>[] {
  return suites.map(({ results: _r, meta: _m, history: _h, ...def }) => def);
}

function definitionFields(s: AutomationSuite, name: string) {
  return [name, s.text, s.startUrl, s.useStartUrl, s.stopOnFail, s.resetMode, s.setupCase];
}

function importBaseName(name: string): string {
  return name.replace(/ \(imported\)$/, '');
}

function importDefinitionKey(s: AutomationSuite): string {
  return JSON.stringify(definitionFields(s, importBaseName(s.name)));
}

/** Merges imported backup automation data (suites[] or legacy text) into an existing store. */
export function mergeImportedSuites(current: AutomationStore, rawAutomation: unknown): AutomationStore {
  if (!rawAutomation || typeof rawAutomation !== 'object') return current;
  const a = rawAutomation as Record<string, unknown>;
  if (Array.isArray(a.suites) && a.suites.length > 0) {
    const seenIncoming = new Set<string>();
    const incoming: AutomationSuite[] = [];
    for (let i = 0; i < a.suites.length; i++) {
      const raw = a.suites[i];
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const explicitId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
      const s = normalizeSuite({ ...obj, id: explicitId || makeId() }, i);
      if (!s) continue;
      const id = seenIncoming.has(s.id) ? makeId() : s.id;
      seenIncoming.add(id);
      incoming.push({ ...s, id });
    }
    if (!incoming.length) return current;
    const suites = [...current.suites];
    const matchingIds = new Map(suites.map((s) => [importDefinitionKey(s), s.id]));
    let requestedActiveId = a.activeSuiteId;
    for (const s of sanitizeSuitesForBackup(incoming)) {
      const key = importDefinitionKey(s);
      const local = suites.find((x) => x.id === s.id);
      if (local && importDefinitionKey(local) === key) continue;
      let id = matchingIds.get(key);
      if (id === undefined) {
        const added = local ? { ...s, id: makeId(), name: `${importBaseName(s.name)} (imported)` } : s;
        suites.push(added);
        id = added.id;
        matchingIds.set(key, id);
      }
      if (s.id === a.activeSuiteId) requestedActiveId = id;
    }
    const activeSuiteId = typeof requestedActiveId === 'string' && suites.some((s) => s.id === requestedActiveId)
      ? requestedActiveId
      : current.activeSuiteId;
    return withMirrors({ suites, activeSuiteId });
  }
  // Legacy backup with only top-level `text` / `startUrl` / `useStartUrl`: update active suite.
  const active = getActiveSuite(current);
  const patch: Partial<AutomationSuite> = {};
  if (typeof a.text === 'string' && a.text) patch.text = a.text;
  if (typeof a.startUrl === 'string') patch.startUrl = a.startUrl;
  if (typeof a.useStartUrl === 'boolean') patch.useStartUrl = a.useStartUrl;
  if (!Object.keys(patch).length) return current;
  return updateSuite(current, active.id, patch);
}

/** Fingerprint of editable suite fields (used to distinguish our own writes from backup imports). */
export function suiteDefinitionsSignature(store: AutomationStore): string {
  return JSON.stringify({
    activeSuiteId: store.activeSuiteId,
    suites: store.suites.map((s) => [s.id, ...definitionFields(s, s.name)]),
  });
}

/** Runtime updates replace their suite fields. Compare those references without serializing screenshots. */
export function pendingSuiteWrite(current: AutomationStore, persisted: AutomationStore): AutomationStore | null {
  if (current === persisted) return null;
  if (suiteDefinitionsSignature(current) !== suiteDefinitionsSignature(persisted)) return current;
  const runtimeChanged = current.suites.some((suite, i) => {
    const saved = persisted.suites[i];
    return suite.results !== saved.results || suite.meta !== saved.meta || suite.history !== saved.history;
  });
  return runtimeChanged ? current : null;
}

/**
 * Merges an external chrome.storage.local update (e.g. backup import) into the in-memory store
 * while preserving in-memory run results/history and any pending debounced edits in the active suite.
 */
export function mergeExternalStoreUpdate(
  current: AutomationStore,
  incoming: AutomationStore,
  opts: { hasPendingEdit: boolean; running: boolean },
): AutomationStore {
  const activeCur = getActiveSuite(current);
  const mergedSuites = incoming.suites.map((ns) => {
    const prev = current.suites.find((x) => x.id === ns.id);
    if (!prev) return ns;
    if (opts.hasPendingEdit && ns.id === activeCur.id) {
      return activeCur;
    }
    return {
      ...ns,
      results: prev.results ?? ns.results,
      meta: prev.meta ?? ns.meta,
      history: prev.history ?? ns.history,
    };
  });
  if (opts.hasPendingEdit && !mergedSuites.some((s) => s.id === activeCur.id)) {
    mergedSuites.unshift(activeCur);
  }
  const keepActive = (opts.running || opts.hasPendingEdit) && mergedSuites.some((s) => s.id === current.activeSuiteId);
  const activeSuiteId = keepActive ? current.activeSuiteId : incoming.activeSuiteId;
  return withMirrors({ suites: mergedSuites, activeSuiteId });
}
