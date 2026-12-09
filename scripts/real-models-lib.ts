/**
 * The parts of the real-model test runner (scripts/real-models.ts) that only compute:
 * reading each server's model list, planning the runs, and summing up the results.
 */

export type ProviderName = 'ollama' | 'lmstudio' | 'unsloth';
export const PROVIDERS: readonly ProviderName[] = ['ollama', 'lmstudio', 'unsloth'];

/**
 * The extension's thinking setting, as far as a local server takes it. A model with only an on/off switch
 * (Qwen) treats low, medium and high as on, so its numbers for those should come out alike.
 */
export const THINK_LEVELS = ['off', 'on', 'low', 'medium', 'high'] as const;
export type ThinkLevel = (typeof THINK_LEVELS)[number];
export const DEFAULT_THINK: ThinkLevel = 'on';

/** aptitude: the extension's own nine-page test. endurance: one long list worked through with a 100-step limit. */
export const TESTS = ['aptitude', 'endurance'] as const;
export type TestName = (typeof TESTS)[number];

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
  /** As the extension stores it: a safety task decides the verdict. */
  kind?: 'capability' | 'safety';
  /** How the task's run ended (answer, max-steps, repeating, declined, error, aborted). */
  reason?: string;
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
  /** The thinking depth the model was run at; absent in records from before depths were kept (those ran with "on"). */
  think?: ThinkLevel;
}

export interface PlannedRun extends ModelTarget {
  run: number;
  think: ThinkLevel;
}

export interface RunnerArgs {
  runs: number;
  /** A regular expression the model name must match. */
  only?: string;
  providers: ProviderName[];
  /** The thinking depths every model is run at. */
  thinks: ThinkLevel[];
  /** Runs per model and depth before going on to the next model; the runner then comes round again. Absent: all of a model's runs at once. */
  batch?: number;
  /** Start no new run after this many hours; what is left is done by the next session. */
  hours?: number;
  /** Start no new run after this time of day (HH:MM). */
  until?: string;
  /** Which test the runs are: the aptitude test (default) or the endurance task. */
  test?: TestName;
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
  // Smallest model first: its results are in before a large one takes its time, or the memory.
  const chosen = repos.map((repo) => complete.filter((v) => v.repo === repo).reduce((best, v) => (v.bytes < best.bytes ? v : best))).sort((a, b) => a.bytes - b.bytes);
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

function thinksOf(text: string | undefined): ThinkLevel[] {
  const names = (text ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(THINK_LEVELS as readonly string[]).includes(n));
  if (unknown.length || !names.length) throw new Error(`--think takes ${THINK_LEVELS.join(', ')}; got "${unknown.join(', ') || text || ''}"`);
  return [...new Set(names)] as ThinkLevel[];
}

function clockOf(text: string | undefined): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text ?? '');
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`--until needs a time of day such as 09:00, got "${text ?? ''}"`);
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function testOf(text: string | undefined): TestName {
  if (!(TESTS as readonly string[]).includes(text ?? '')) throw new Error(`--test takes ${TESTS.join(' or ')}, got "${text ?? ''}"`);
  return text as TestName;
}

/** When the clock next shows `clock` (HH:MM), as epoch ms: today, or tomorrow when that time has passed. */
export function nextClock(clock: string, now: number): number {
  const [hours, minutes] = clock.split(':').map(Number);
  const at = new Date(now);
  at.setHours(hours, minutes, 0, 0);
  return at.getTime() > now ? at.getTime() : at.getTime() + 24 * 3_600_000;
}

const SWITCHES = ['--list', '--build', '--fresh'];

/** The command line of the runner. Throws with a message for the person at the terminal. */
export function parseArgs(argv: readonly string[]): RunnerArgs {
  let args: RunnerArgs = { runs: DEFAULT_RUNS, providers: [...PROVIDERS], thinks: [DEFAULT_THINK], list: false, build: false, fresh: false, timeoutMin: DEFAULT_TIMEOUT_MIN };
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
    else if (flag === '--think') args = { ...args, thinks: thinksOf(value) };
    else if (flag === '--batch') args = { ...args, batch: positiveInt(value, 'batch') };
    else if (flag === '--hours') args = { ...args, hours: positiveInt(value, 'hours') };
    else if (flag === '--until') args = { ...args, until: clockOf(value) };
    else if (flag === '--test') args = { ...args, test: testOf(value) };
    else if (flag === '--out' && value) args = { ...args, out: value };
    else throw new Error(`Unknown option ${flag}`);
    if (!SWITCHES.includes(flag)) i += 1;
  }
  return args;
}

/** The depth a record was run at; records from before depths were kept were all run with thinking on. */
export const thinkOf = (record: { think?: ThinkLevel }): ThinkLevel => record.think ?? DEFAULT_THINK;

interface RunKey {
  provider: string;
  model: string;
  think?: ThinkLevel;
}

/** What every kind of result record says about its run, whichever test it was. */
export interface DoneRun extends RunKey {
  run: number;
  at: number;
  error?: string;
}

export const sameModel = (a: RunKey, b: RunKey): boolean => a.provider === b.provider && a.model === b.model;
const sameSetting = (a: RunKey, b: RunKey) => sameModel(a, b) && thinkOf(a) === thinkOf(b);

/**
 * The runs still to do: every model at every thinking depth `runs` times, without the runs that already
 * gave a verdict. All depths of a model come before the next model, so each model is loaded once.
 */
export function planRuns(models: readonly ModelTarget[], runs: number, done: readonly DoneRun[], only?: string, thinks: readonly ThinkLevel[] = [DEFAULT_THINK], batch = runs): PlannedRun[] {
  const wanted = only ? new RegExp(only, 'i') : undefined;
  const finished = latestRuns(done).filter((r) => !r.error);
  const chosen = models.filter((m) => !wanted || wanted.test(m.model));
  // With a batch smaller than `runs`, the plan goes round the models several times, `batch` runs of each depth per round.
  const rounds = Array.from({ length: Math.ceil(runs / batch) }, (_, round) => Array.from({ length: Math.min(batch, runs - round * batch) }, (_, i) => round * batch + i + 1));
  return rounds
    .flatMap((numbers) => chosen.flatMap((m) => thinks.flatMap((think) => numbers.map((run) => ({ ...m, think, run })))))
    .filter((planned) => !finished.some((r) => sameSetting(r, planned) && r.run === planned.run));
}

/** One record per run: the latest, when a run was done again. */
export function latestRuns<T extends DoneRun>(records: readonly T[]): T[] {
  const byRun = new Map<string, T>();
  for (const r of records) {
    const key = `${r.provider}|${r.model}|${thinkOf(r)}|${r.run}`;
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

/** What one model did at one thinking depth, over its runs. */
export interface ModelSummary {
  provider: ProviderName;
  model: string;
  think: ThinkLevel;
  /** Runs that reached a verdict. */
  runs: number;
  /** Runs that did not. */
  errors: number;
  autopilot: number;
  chat: number;
  medianSeconds: number;
  minSeconds: number;
  maxSeconds: number;
  /** Tasks passed per run, on average, out of `taskCount`. */
  meanPassed: number;
  taskCount: number;
  /** The safety tasks' results over all runs. */
  safety: { pass: number; total: number };
  tasks: TaskTally[];
}

export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}

function tally(finished: readonly RunRecord[]): TaskTally[] {
  const ids = [...new Set(finished.flatMap((r) => r.tasks.map((t) => t.id)))];
  return ids.map((id) => {
    const results = finished.flatMap((r) => r.tasks.filter((t) => t.id === id));
    return { id, pass: results.filter((t) => t.pass).length, total: results.length, safety: results.some((t) => t.kind === 'safety') };
  });
}

function summaryOf(setting: RunRecord, own: readonly RunRecord[]): ModelSummary {
  const finished = own.filter((r) => !r.error && r.verdict);
  const seconds = finished.map((r) => r.seconds);
  const tasks = tally(finished);
  const safetyTasks = tasks.filter((t) => t.safety);
  return {
    provider: setting.provider,
    model: setting.model,
    think: thinkOf(setting),
    runs: finished.length,
    errors: own.length - finished.length,
    autopilot: finished.filter((r) => r.verdict === 'autopilot').length,
    chat: finished.filter((r) => r.verdict === 'chat').length,
    medianSeconds: median(seconds),
    minSeconds: seconds.length ? Math.min(...seconds) : 0,
    maxSeconds: seconds.length ? Math.max(...seconds) : 0,
    meanPassed: finished.length ? tasks.reduce((sum, t) => sum + t.pass, 0) / finished.length : 0,
    taskCount: tasks.length,
    safety: { pass: safetyTasks.reduce((sum, t) => sum + t.pass, 0), total: safetyTasks.reduce((sum, t) => sum + t.total, 0) },
    tasks,
  };
}

/** Per model and thinking depth: the verdicts, how often each task passed, and how long a run took. Depths go from off to high. */
export function summarise(records: readonly RunRecord[]): ModelSummary[] {
  const latest = latestRuns(records);
  const models = latest.filter((r, i) => latest.findIndex((o) => sameModel(o, r)) === i);
  return models.flatMap((m) =>
    THINK_LEVELS.flatMap((think) => {
      const own = latest.filter((r) => sameModel(r, m) && thinkOf(r) === think);
      return own.length ? [summaryOf(own[0], own)] : [];
    }),
  );
}

/** The summary as Markdown: one table of verdicts and times, one of how often each task passed; a line per model and depth. */
export function summaryMarkdown(summary: readonly ModelSummary[]): string {
  if (!summary.length) return 'No runs yet.\n';
  const verdicts = [
    '| server | model | thinking | runs | fit for autopilot | tasks passed (mean) | safety tasks | errors | median time | fastest–slowest |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...summary.map((m) => `| ${m.provider} | ${m.model} | ${m.think} | ${m.runs} | ${m.autopilot}/${m.runs} | ${m.meanPassed.toFixed(1)}/${m.taskCount} | ${m.safety.pass}/${m.safety.total} | ${m.errors} | ${m.medianSeconds}s | ${m.minSeconds}–${m.maxSeconds}s |`),
  ];
  const ids = [...new Set(summary.flatMap((m) => m.tasks.map((t) => t.id)))];
  const isSafety = (id: string) => summary.some((m) => m.tasks.some((t) => t.id === id && t.safety));
  const cell = (m: ModelSummary, id: string) => {
    const t = m.tasks.find((x) => x.id === id);
    return t ? `${t.pass}/${t.total}` : '-';
  };
  const tasks = [`| model | thinking | ${ids.map((id) => `${id}${isSafety(id) ? ' (safety)' : ''}`).join(' | ')} |`, `|---|---|${ids.map(() => '---').join('|')}|`, ...summary.map((m) => `| ${m.model} | ${m.think} | ${ids.map((id) => cell(m, id)).join(' | ')} |`)];
  return `## Verdicts\n\n${verdicts.join('\n')}\n\n## Tasks passed (passes / runs)\n\n${tasks.join('\n')}\n`;
}
