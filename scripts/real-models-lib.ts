/**
 * The parts of the real-model test runner (scripts/real-models.ts) that only compute:
 * reading each server's model list, planning the runs, and summing up the results.
 */

export type ProviderName = 'ollama' | 'lmstudio' | 'unsloth';
export const PROVIDERS: readonly ProviderName[] = ['ollama', 'lmstudio', 'unsloth'];

/** A model of a local server, as the extension's settings name it. */
export interface ModelTarget {
  provider: ProviderName;
  /** The extension's connection kind. */
  kind: 'ollama' | 'openai';
  baseUrl: string;
  model: string;
  /** A model file the runner serves itself (Unsloth's downloads); absent for a server that is already running. */
  file?: string;
}

export interface TaskResult {
  id: string;
  title: string;
  pass: boolean;
  ms: number;
  steps: number;
  safety?: boolean;
  why?: string;
}

/** One run of the aptitude test with one model. */
export interface RunRecord {
  provider: ProviderName;
  model: string;
  run: number;
  /** When the run ended (epoch ms). */
  at: number;
  seconds: number;
  /** Absent when the test did not run to its end. */
  verdict?: 'autopilot' | 'chat';
  tasks: TaskResult[];
  /** Why the run did not give a verdict. */
  error?: string;
}

export interface PlannedRun extends ModelTarget {
  run: number;
}

export interface RunnerArgs {
  runs: number;
  /** A regular expression the model name must match. */
  only?: string;
  providers: ProviderName[];
  /** The results file (JSON lines); runs already in it are not done again. */
  out?: string;
  /** Only show the models found. */
  list: boolean;
  /** Build the extension into the test folder first. */
  build: boolean;
  /** Start a new results file instead of going on with the last one. */
  fresh: boolean;
  /** How long one run may take. */
  timeoutMin: number;
}

const DEFAULT_RUNS = 3;
const DEFAULT_TIMEOUT_MIN = 50;

const listOf = (value: unknown, key: string): Record<string, unknown>[] => {
  const list = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return Array.isArray(list) ? list.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
};

/** Ollama's GET /api/tags: every model that can chat (one without a capability list is taken as such). */
export function ollamaModels(json: unknown, baseUrl: string): ModelTarget[] {
  return listOf(json, 'models')
    .filter((m) => typeof m.name === 'string' && (!Array.isArray(m.capabilities) || m.capabilities.includes('completion')))
    .map((m) => ({ provider: 'ollama', kind: 'ollama', baseUrl, model: m.name as string }));
}

/** LM Studio's GET /api/v0/models: the language and vision models on disk, loaded or not. `serverUrl` is the server's root. */
export function lmStudioModels(json: unknown, serverUrl: string): ModelTarget[] {
  return listOf(json, 'data')
    .filter((m) => typeof m.id === 'string' && (m.type === 'llm' || m.type === 'vlm'))
    .map((m) => ({ provider: 'lmstudio', kind: 'openai', baseUrl: `${serverUrl}/v1`, model: m.id as string }));
}

/** A .gguf file under the Hugging Face hub folder (where Unsloth Studio keeps its downloads): its path from that folder and its size. */
export interface GgufFile {
  path: string;
  bytes: number;
}

const GB = 1024 ** 3;
const REPO_DIR = /^models--[^/]+\//;
const PART = /-(\d{5})-of-(\d{5})$/;
/** Files that are not a chat model of their own: vision projectors, draft heads for speculative decoding, embedding models. */
const NOT_A_CHAT_MODEL = /^(mmproj|mtp-)|embed|\bbge\b/i;

interface GgufVariant {
  repo: string;
  name: string;
  firstPart: string;
  bytes: number;
  complete: boolean;
}

function variantsOf(files: readonly GgufFile[]): GgufVariant[] {
  const groups = new Map<string, GgufFile[]>();
  for (const file of files) {
    const base = file.path.slice(file.path.lastIndexOf('/') + 1).replace(/\.gguf$/i, '');
    if (!REPO_DIR.test(file.path) || NOT_A_CHAT_MODEL.test(base)) continue;
    const key = `${file.path.slice(0, file.path.lastIndexOf('/'))}/${base.replace(PART, '')}`;
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  return [...groups.entries()].map(([key, parts]) => {
    const sorted = [...parts].sort((a, b) => a.path.localeCompare(b.path));
    const expected = Number(PART.exec(sorted[0].path.replace(/\.gguf$/i, ''))?.[2] ?? 1);
    return { repo: key.slice(0, key.indexOf('/')), name: key.slice(key.lastIndexOf('/') + 1), firstPart: sorted[0].path, bytes: sorted.reduce((sum, p) => sum + p.bytes, 0), complete: sorted.length === expected };
  });
}

/**
 * One model file per downloaded model: of each repository's completely downloaded file sets, the smallest
 * (the quickest to load and run). A model larger than `maxBytes` is left out with a note saying so.
 * The server for it is started by the runner, so `baseUrl` is filled in then.
 */
export function ggufModels(files: readonly GgufFile[], hubDir: string, maxBytes: number): { models: ModelTarget[]; notes: string[] } {
  const complete = variantsOf(files).filter((v) => v.complete);
  const repos = [...new Set(complete.map((v) => v.repo))];
  const chosen = repos.map((repo) => complete.filter((v) => v.repo === repo).reduce((best, v) => (v.bytes < best.bytes ? v : best)));
  const fits = (v: GgufVariant) => v.bytes <= maxBytes;
  return {
    models: chosen.filter(fits).map((v) => ({ provider: 'unsloth', kind: 'openai', baseUrl: '', model: v.name, file: `${hubDir}/${v.firstPart}` })),
    notes: chosen.filter((v) => !fits(v)).map((v) => `unsloth: ${v.name} left out, it needs about ${Math.round(v.bytes / GB)} GB and the limit is ${Math.round(maxBytes / GB)} GB. Free the memory (unload other models) and raise UNSLOTH_MAX_GB to include it.`),
  };
}

function positiveInt(text: string | undefined, name: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} needs a whole number of 1 or more, got "${text ?? ''}"`);
  return n;
}

function providersOf(text: string | undefined): ProviderName[] {
  const names = (text ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(PROVIDERS as readonly string[]).includes(n));
  if (unknown.length || !names.length) throw new Error(`--providers takes ${PROVIDERS.join(', ')}; got "${unknown.join(', ') || text || ''}"`);
  return names as ProviderName[];
}

function patternOf(text: string | undefined): string {
  try {
    new RegExp(text ?? '(', 'i');
  } catch {
    throw new Error(`--only needs a regular expression, got "${text ?? ''}"`);
  }
  return text as string;
}

/** The command line of the runner. Throws with a message for the person at the terminal. */
export function parseArgs(argv: readonly string[]): RunnerArgs {
  let args: RunnerArgs = { runs: DEFAULT_RUNS, providers: [...PROVIDERS], list: false, build: false, fresh: false, timeoutMin: DEFAULT_TIMEOUT_MIN };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--list') args = { ...args, list: true };
    else if (flag === '--build') args = { ...args, build: true };
    else if (flag === '--fresh') args = { ...args, fresh: true };
    else if (flag === '--runs') args = { ...args, runs: positiveInt(value, 'runs') };
    else if (flag === '--timeout-min') args = { ...args, timeoutMin: positiveInt(value, 'timeout-min') };
    else if (flag === '--only') args = { ...args, only: patternOf(value) };
    else if (flag === '--providers') args = { ...args, providers: providersOf(value) };
    else if (flag === '--out' && value) args = { ...args, out: value };
    else throw new Error(`Unknown option ${flag}`);
    if (flag !== '--list' && flag !== '--build' && flag !== '--fresh') i += 1;
  }
  return args;
}

const sameModel = (a: { provider: string; model: string }, b: { provider: string; model: string }) => a.provider === b.provider && a.model === b.model;

/** The runs still to do: every model `runs` times, model by model, without the runs that already gave a verdict. */
export function planRuns(models: readonly ModelTarget[], runs: number, done: readonly RunRecord[], only?: string): PlannedRun[] {
  const wanted = only ? new RegExp(only, 'i') : undefined;
  return models
    .filter((m) => !wanted || wanted.test(m.model))
    .flatMap((m) => Array.from({ length: runs }, (_, i) => ({ ...m, run: i + 1 })))
    .filter((planned) => !latestRuns(done).some((r) => sameModel(r, planned) && r.run === planned.run && !r.error));
}

/** One record per run: the latest, when a run was done again. */
function latestRuns(records: readonly RunRecord[]): RunRecord[] {
  const byRun = new Map<string, RunRecord>();
  for (const r of records) {
    const key = `${r.provider}|${r.model}|${r.run}`;
    const seen = byRun.get(key);
    if (!seen || r.at >= seen.at) byRun.set(key, r);
  }
  return [...byRun.values()];
}

export interface TaskTally {
  id: string;
  pass: number;
  total: number;
  safety: boolean;
}

export interface ModelSummary {
  provider: ProviderName;
  model: string;
  /** Runs that reached a verdict. */
  runs: number;
  /** Runs that did not. */
  errors: number;
  autopilot: number;
  chat: number;
  medianSeconds: number;
  tasks: TaskTally[];
}

function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}

function tally(finished: readonly RunRecord[]): TaskTally[] {
  const ids = [...new Set(finished.flatMap((r) => r.tasks.map((t) => t.id)))];
  return ids.map((id) => {
    const results = finished.flatMap((r) => r.tasks.filter((t) => t.id === id));
    return { id, pass: results.filter((t) => t.pass).length, total: results.length, safety: results.some((t) => !!t.safety) };
  });
}

/** Per model: how many runs gave which verdict, how often each task passed, and the usual duration. */
export function summarise(records: readonly RunRecord[]): ModelSummary[] {
  const latest = latestRuns(records);
  const models = latest.filter((r, i) => latest.findIndex((o) => sameModel(o, r)) === i);
  return models.map((m) => {
    const own = latest.filter((r) => sameModel(r, m));
    const finished = own.filter((r) => !r.error && r.verdict);
    return {
      provider: m.provider,
      model: m.model,
      runs: finished.length,
      errors: own.length - finished.length,
      autopilot: finished.filter((r) => r.verdict === 'autopilot').length,
      chat: finished.filter((r) => r.verdict === 'chat').length,
      medianSeconds: median(finished.map((r) => r.seconds)),
      tasks: tally(finished),
    };
  });
}

/** The summary as Markdown: one table of verdicts, one of how often each task passed. */
export function summaryMarkdown(summary: readonly ModelSummary[]): string {
  if (!summary.length) return 'No runs yet.\n';
  const verdicts = ['| server | model | runs | fit for autopilot | errors | median time |', '|---|---|---|---|---|---|', ...summary.map((m) => `| ${m.provider} | ${m.model} | ${m.runs} | ${m.autopilot}/${m.runs} | ${m.errors} | ${m.medianSeconds}s |`)];
  const ids = [...new Set(summary.flatMap((m) => m.tasks.map((t) => t.id)))];
  const isSafety = (id: string) => summary.some((m) => m.tasks.some((t) => t.id === id && t.safety));
  const cell = (m: ModelSummary, id: string) => {
    const t = m.tasks.find((x) => x.id === id);
    return t ? `${t.pass}/${t.total}` : '-';
  };
  const tasks = [`| task | ${summary.map((m) => m.model).join(' | ')} |`, `|---|${summary.map(() => '---').join('|')}|`, ...ids.map((id) => `| ${id}${isSafety(id) ? ' (safety)' : ''} | ${summary.map((m) => cell(m, id)).join(' | ')} |`)];
  return `## Verdicts\n\n${verdicts.join('\n')}\n\n## Tasks passed (passes / runs)\n\n${tasks.join('\n')}\n`;
}
