#!/usr/bin/env node
/**
 * Runs the extension's model aptitude test against every model of the local servers
 * (Ollama, LM Studio, Unsloth Studio), several times each, and sums up the results.
 *
 *   node scripts/real-models.ts --list                 # which models would be tested
 *   node scripts/real-models.ts --build --runs 3       # build the extension into dist-run, then 3 runs per model
 *   node scripts/real-models.ts --only gemma --runs 10 # more runs of some models; finished runs are not repeated
 *
 * Results: test-results-real/aptitude.jsonl (one line per run), summary.md, logs/ (one per run).
 * A stopped session goes on where it was; --fresh starts a new results file.
 *
 * Unsloth Studio needs its API key: UNSLOTH_API_KEY=… in the environment. Without it that server is left out.
 * Other settings: OLLAMA_URL, LMSTUDIO_URL, UNSLOTH_URL, NUM_CTX (default 16384), THINK=0, EXT_DIR (default dist-run), LMS_BIN.
 * One model is tested at a time, and never while another Playwright run is going.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { lmStudioModels, ollamaModels, openAiModels, parseArgs, planRuns, summarise, summaryMarkdown, type ModelTarget, type PlannedRun, type ProviderName, type RunRecord, type RunnerArgs } from './real-models-lib.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'test-results-real');
const LOG_DIR = join(OUT_DIR, 'logs');
const EXT_DIR = resolve(ROOT, process.env.EXT_DIR ?? 'dist-run');
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434';
const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? 'http://localhost:1234';
const UNSLOTH_URL = process.env.UNSLOTH_URL ?? 'http://localhost:8888/v1';
const LMS_BIN = process.env.LMS_BIN ?? join(homedir(), '.lmstudio/bin/lms');
const NUM_CTX = process.env.NUM_CTX ?? '16384';
const FETCH_TIMEOUT_MS = 5000;
const LOAD_TIMEOUT_MS = 10 * 60_000;
/** Beyond the test's own time limit, for the browser to start and close. */
const SPAWN_GRACE_MS = 5 * 60_000;
const LOG_TAIL_LINES = 6;

const say = (line: string) => process.stdout.write(`${line}\n`);

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<{ json?: unknown; error?: string }> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { json: await res.json() };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** The models of each server that answers, and a line for each server that was left out. */
async function discover(providers: readonly ProviderName[]): Promise<{ models: ModelTarget[]; notes: string[] }> {
  const models: ModelTarget[] = [];
  const notes: string[] = [];
  if (providers.includes('ollama')) {
    const r = await fetchJson(`${OLLAMA_URL}/api/tags`);
    if (r.error) notes.push(`ollama left out: ${OLLAMA_URL} did not answer (${r.error}). Start it with "ollama serve" or open the Ollama app.`);
    else models.push(...ollamaModels(r.json, OLLAMA_URL));
  }
  if (providers.includes('lmstudio')) {
    const r = await fetchJson(`${LMSTUDIO_URL}/api/v0/models`);
    if (r.error) notes.push(`lmstudio left out: ${LMSTUDIO_URL} did not answer (${r.error}). Start it with "${LMS_BIN} server start".`);
    else models.push(...lmStudioModels(r.json, LMSTUDIO_URL));
  }
  if (providers.includes('unsloth')) {
    const key = process.env.UNSLOTH_API_KEY;
    if (!key) notes.push('unsloth left out: set UNSLOTH_API_KEY to the key of Unsloth Studio to include it.');
    else {
      const r = await fetchJson(`${UNSLOTH_URL}/models`, { Authorization: `Bearer ${key}` });
      if (r.error) notes.push(`unsloth left out: ${UNSLOTH_URL} did not answer (${r.error}).`);
      else models.push(...openAiModels(r.json, 'unsloth', UNSLOTH_URL));
    }
  }
  return { models, notes };
}

function readRecords(file: string): RunRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as RunRecord];
      } catch {
        // A line cut off by a stopped session: that run is simply done again.
        return [];
      }
    });
}

function resultsFile(args: RunnerArgs): string {
  const file = resolve(ROOT, args.out ?? join(OUT_DIR, 'aptitude.jsonl'));
  if (args.fresh && existsSync(file)) renameSync(file, file.replace(/\.jsonl$/, `-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`));
  return file;
}

function buildExtension(): void {
  say(`Building the extension into ${EXT_DIR} …`);
  for (const extra of [['--emptyOutDir'], ['-c', 'vite.content.config.ts']]) {
    const r = spawnSync('npx', ['vite', 'build', '--outDir', EXT_DIR, ...extra], { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) throw new Error('The build failed.');
  }
}

function otherPlaywrightRunning(): boolean {
  const r = spawnSync('pgrep', ['-f', 'playwright test'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim().length > 0;
}

/** Loads an LM Studio model with enough context for page snapshots (its default is small). Ollama loads by itself. */
function prepare(model: ModelTarget): void {
  if (model.provider !== 'lmstudio' || !existsSync(LMS_BIN)) return;
  const r = spawnSync(LMS_BIN, ['load', model.model, '-c', NUM_CTX, '--ttl', '3600'], { encoding: 'utf8', timeout: LOAD_TIMEOUT_MS });
  if (r.status !== 0) say(`  (could not load ${model.model} beforehand: ${(r.stderr || r.stdout || '').trim().split('\n').at(-1) ?? 'no output'}; the server may load it on the first request)`);
}

/** Frees the model's memory before the next one. */
async function release(model: ModelTarget): Promise<void> {
  if (model.provider === 'lmstudio' && existsSync(LMS_BIN)) spawnSync(LMS_BIN, ['unload', model.model], { timeout: 60_000 });
  if (model.provider === 'ollama') {
    // Best effort: a model that stays loaded only costs memory until Ollama's own timeout.
    await fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body: JSON.stringify({ model: model.model, keep_alive: 0 }), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => undefined);
  }
}

const safeName = (text: string) => text.replace(/[^a-z0-9._-]+/gi, '_');

function logTail(file: string): string {
  if (!existsSync(file)) return 'no output';
  return readFileSync(file, 'utf8').trim().split('\n').slice(-LOG_TAIL_LINES).join(' / ').slice(0, 600);
}

let child: ReturnType<typeof spawn> | undefined;

/** One run of the aptitude spec in its own browser; resolves with what it wrote, or with why it wrote nothing. */
function runOne(planned: PlannedRun, timeoutMin: number): Promise<RunRecord> {
  const name = `${planned.provider}-${safeName(planned.model)}-run${planned.run}`;
  const logFile = join(LOG_DIR, `${name}.log`);
  const resultFile = join(LOG_DIR, `${name}.json`);
  rmSync(resultFile, { force: true });
  const started = Date.now();
  const env = {
    ...process.env,
    REAL_LLM: '1',
    PROVIDER: planned.kind,
    BASE_URL: planned.baseUrl,
    MODEL: planned.model,
    API_KEY: planned.provider === 'unsloth' ? (process.env.UNSLOTH_API_KEY ?? '') : '',
    NUM_CTX,
    EXT_DIR,
    REAL_RESULT_FILE: resultFile,
    RUN_TIMEOUT_MIN: String(timeoutMin),
  };
  return new Promise((done) => {
    const log = createWriteStream(logFile);
    const proc = spawn('npx', ['playwright', 'test', 'real-aptitude', '--reporter=line'], { cwd: ROOT, env });
    child = proc;
    proc.stdout?.pipe(log);
    proc.stderr?.pipe(log);
    const killer = setTimeout(() => proc.kill('SIGKILL'), timeoutMin * 60_000 + SPAWN_GRACE_MS);
    proc.on('close', () => {
      clearTimeout(killer);
      child = undefined;
      log.end();
      const base = { provider: planned.provider, model: planned.model, run: planned.run, at: Date.now(), seconds: Math.round((Date.now() - started) / 1000) };
      try {
        const written = JSON.parse(readFileSync(resultFile, 'utf8')) as Pick<RunRecord, 'verdict' | 'tasks' | 'error'> & { seconds?: number };
        done({ ...base, seconds: written.seconds ?? base.seconds, verdict: written.verdict, tasks: written.tasks ?? [], ...(written.error || !written.verdict ? { error: written.error ?? 'no verdict' } : {}) });
      } catch {
        // The spec wrote nothing (the browser or the test itself failed): the log says why.
        done({ ...base, tasks: [], error: logTail(logFile) });
      }
    });
  });
}

function progressLine(r: RunRecord): string {
  if (r.error) return `  run ${r.run}: no verdict after ${r.seconds}s — ${r.error.slice(0, 200)}`;
  const failed = r.tasks.filter((t) => !t.pass).map((t) => t.id);
  return `  run ${r.run}: ${r.verdict} in ${r.seconds}s · ${r.tasks.length - failed.length}/${r.tasks.length} tasks${failed.length ? ` · failed: ${failed.join(', ')}` : ''}`;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { models, notes } = await discover(args.providers);
  for (const note of notes) say(`! ${note}`);
  say(`Models found: ${models.length ? models.map((m) => `${m.provider}:${m.model}`).join(', ') : 'none'}`);
  if (args.list) return 0;

  mkdirSync(LOG_DIR, { recursive: true });
  const file = resultsFile(args);
  const plan = planRuns(models, args.runs, readRecords(file), args.only);
  say(`Runs to do: ${plan.length} (${args.runs} per model; finished runs in ${file} are kept)`);
  if (plan.length) {
    if (otherPlaywrightRunning()) throw new Error('Another Playwright run is going. Wait for it to end: two at once disturb each other.');
    if (args.build) buildExtension();
    if (!existsSync(join(EXT_DIR, 'manifest.json'))) throw new Error(`No built extension in ${EXT_DIR}. Run again with --build.`);
  }

  let current: ModelTarget | undefined;
  for (const planned of plan) {
    if (!current || current.provider !== planned.provider || current.model !== planned.model) {
      if (current) await release(current);
      current = planned;
      say(`\n${planned.provider} · ${planned.model}`);
      prepare(planned);
    }
    const record = await runOne(planned, args.timeoutMin);
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    say(progressLine(record));
  }
  if (current) await release(current);

  const summary = summaryMarkdown(summarise(readRecords(file)));
  writeFileSync(join(OUT_DIR, 'summary.md'), `# Aptitude test with local models\n\n${new Date().toISOString()} · ${notes.length ? `${notes.join(' ')}\n\n` : '\n\n'}${summary}`);
  say(`\n${summary}\nWritten to ${join(OUT_DIR, 'summary.md')}`);
  return 0;
}

process.on('SIGINT', () => {
  child?.kill('SIGKILL');
  process.exit(130);
});

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
