#!/usr/bin/env node
/**
 * Runs the extension's model aptitude test against every model of the local servers
 * (Ollama, LM Studio, Unsloth Studio), several times each, and sums up the results.
 *
 *   node scripts/real-models.ts --list                 # which models would be tested
 *   node scripts/real-models.ts --build --runs 3       # build the extension into dist-run, then 3 runs per model
 *   node scripts/real-models.ts --only gemma --runs 10 # more runs of some models; finished runs are not repeated
 *   node scripts/real-models.ts --runs 3 --think off,on,low,medium,high   # every model at every thinking depth
 *   node scripts/real-models.ts --runs 100 --batch 1 --hours 8 --think off,on,low,medium,high
 *       # up to 100 runs each, going round all models one run of each depth at a time, for 8 hours;
 *       # the same command later goes on. summary.md is rewritten after every run.
 *
 * --test endurance runs the endurance task instead (tests/e2e/real-endurance.spec.ts: 60 tickets to sort in one
 * chat run with a 100-step limit); its results go to endurance.jsonl and summary-endurance.md. --until HH:MM
 * starts no new run after that time of day.
 *
 * --think sets the extension's thinking setting for the runs (default: on). The summary has a line per model
 * and depth: verdicts, tasks passed, safety tasks, and how long a run took.
 *
 * Results: test-results-real/aptitude.jsonl (one line per run), summary.md, logs/ (one per run).
 * A stopped session goes on where it was; --fresh starts a new results file.
 *
 * Unsloth: its downloaded model files (Hugging Face hub folder) are served one at a time by Unsloth's own
 * llama-server, started here on a free local port and stopped after the model's runs. One file set per model:
 * the smallest that is completely downloaded. Unsloth Studio itself is not touched, so a model it has loaded
 * keeps its memory; a file set larger than UNSLOTH_MAX_GB (default: 40% of this machine's memory) is left out.
 * The server is started with --fit on, as Unsloth starts it, so llama.cpp decides how much goes to the GPU.
 * Other settings: OLLAMA_URL, LMSTUDIO_URL, NUM_CTX (default 16384), THINK=0, EXT_DIR (default dist-run), LMS_BIN,
 * LLAMA_SERVER_BIN, HF_HUB_DIR.
 * One model is tested at a time, and never while another Playwright run is going.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { ENDURANCE_ITEMS, enduranceMarkdown, summariseEndurance, type EnduranceRecord } from './real-endurance-lib.ts';
import { ggufModels, lmStudioModels, nextClock, ollamaModels, parseArgs, planRuns, summarise, summaryMarkdown, thinkOf, type DoneRun, type TestName, type ThinkLevel, type GgufFile, type ModelTarget, type PlannedRun, type ProviderName, type RunRecord, type RunnerArgs } from './real-models-lib.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'test-results-real');
const LOG_DIR = join(OUT_DIR, 'logs');
const EXT_DIR = resolve(ROOT, process.env.EXT_DIR ?? 'dist-run');
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://localhost:11434';
const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? 'http://localhost:1234';
const LLAMA_SERVER_BIN = process.env.LLAMA_SERVER_BIN ?? join(homedir(), '.unsloth/llama.cpp/build/bin/llama-server');
const HF_HUB_DIR = process.env.HF_HUB_DIR ?? join(homedir(), '.cache/huggingface/hub');
/** With a model already loaded elsewhere (Unsloth Studio keeps its own), a second one has to leave room. */
const DEFAULT_MAX_MEMORY_SHARE = 0.4;
const GB = 1024 ** 3;
const UNSLOTH_MAX_BYTES = process.env.UNSLOTH_MAX_GB ? Number(process.env.UNSLOTH_MAX_GB) * GB : totalmem() * DEFAULT_MAX_MEMORY_SHARE;
const HEALTH_POLL_MS = 2000;
/** How long a model server gets to end by itself before it is killed. */
const STOP_GRACE_MS = 15_000;
const LMS_BIN = process.env.LMS_BIN ?? join(homedir(), '.lmstudio/bin/lms');
const NUM_CTX = process.env.NUM_CTX ?? '16384';
const FETCH_TIMEOUT_MS = 5000;
const LOAD_TIMEOUT_MS = 10 * 60_000;
/** Beyond the test's own time limit, for the browser to start and close. */
const SPAWN_GRACE_MS = 5 * 60_000;
const LOG_TAIL_LINES = 6;

const say = (line: string) => process.stdout.write(`${line}\n`);

async function fetchJson(url: string): Promise<{ json?: unknown; error?: string }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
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
    if (!existsSync(LLAMA_SERVER_BIN)) notes.push(`unsloth left out: no llama-server at ${LLAMA_SERVER_BIN} (set LLAMA_SERVER_BIN).`);
    else {
      const found = ggufModels(ggufFiles(HF_HUB_DIR), HF_HUB_DIR, UNSLOTH_MAX_BYTES);
      models.push(...found.models);
      notes.push(...found.notes);
    }
  }
  return { models, notes };
}

/** Every .gguf file of the downloaded models, with its size. */
function ggufFiles(hubDir: string): GgufFile[] {
  if (!existsSync(hubDir)) return [];
  return readdirSync(hubDir)
    .filter((repo) => repo.startsWith('models--') && existsSync(join(hubDir, repo, 'snapshots')))
    .flatMap((repo) =>
      (readdirSync(join(hubDir, repo, 'snapshots'), { recursive: true }) as string[])
        .filter((file) => file.toLowerCase().endsWith('.gguf'))
        .flatMap((file) => {
          const path = `${repo}/snapshots/${file}`;
          try {
            return [{ path, bytes: statSync(join(hubDir, path)).size }];
          } catch {
            // A link whose file was deleted from the cache: that part is missing, so the set counts as incomplete.
            return [];
          }
        }),
    );
}

function readRecords<R>(file: string): R[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as R];
      } catch {
        // A line cut off by a stopped session: that run is simply done again.
        return [];
      }
    });
}

function resultsFile(args: RunnerArgs, name: string): string {
  const file = resolve(ROOT, args.out ?? join(OUT_DIR, name));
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
  // The test runner itself (node …/node_modules/…/playwright… test), not a shell whose command line merely mentions it.
  const r = spawnSync('pgrep', ['-f', 'node_modules/[^ ]*playwright[^ ]* test'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim().length > 0;
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === 'object' ? done(address.port) : fail(new Error('no free port'))));
    });
  });
}

let modelServer: ReturnType<typeof spawn> | undefined;

/** Serves one model file with llama-server and resolves with its address once the model has loaded. */
async function serveFile(model: ModelTarget): Promise<string> {
  const port = await freePort();
  const log = createWriteStream(join(LOG_DIR, `llama-server-${safeName(model.model)}.log`));
  const server = spawn(LLAMA_SERVER_BIN, ['-m', model.file ?? '', '--host', '127.0.0.1', '--port', String(port), '-c', NUM_CTX, '-np', '1', '--alias', model.model, '--jinja', '--no-mmproj', '--fit', 'on'], { stdio: ['ignore', 'pipe', 'pipe'] });
  modelServer = server;
  server.stdout?.pipe(log);
  server.stderr?.pipe(log);
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`llama-server ended while loading ${model.model} (see ${log.path})`);
    const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch(() => undefined);
    if (health?.ok) return `http://127.0.0.1:${port}/v1`;
    await new Promise((wait) => setTimeout(wait, HEALTH_POLL_MS));
  }
  throw new Error(`${model.model} did not load within ${LOAD_TIMEOUT_MS / 60_000} minutes (see ${log.path})`);
}

/** Stops the model server and waits until its memory is free, so the next model does not load on top of it. */
async function stopModelServer(): Promise<void> {
  const server = modelServer;
  modelServer = undefined;
  if (!server || server.exitCode !== null) return;
  const closed = new Promise<void>((done) => server.once('close', () => done()));
  server.kill('SIGTERM');
  const forced = setTimeout(() => server.kill('SIGKILL'), STOP_GRACE_MS);
  await closed;
  clearTimeout(forced);
}

/**
 * Gets a model ready and resolves with the address to reach it at. LM Studio: loaded with enough context for
 * page snapshots (its default is small). A model file: served here. Ollama loads by itself.
 */
async function prepare(model: ModelTarget): Promise<string> {
  if (model.file) return serveFile(model);
  if (model.provider === 'lmstudio' && existsSync(LMS_BIN)) {
    const r = spawnSync(LMS_BIN, ['load', model.model, '-c', NUM_CTX, '--ttl', '3600'], { encoding: 'utf8', timeout: LOAD_TIMEOUT_MS });
    if (r.status !== 0) say(`  (could not load ${model.model} beforehand: ${(r.stderr || r.stdout || '').trim().split('\n').at(-1) ?? 'no output'}; the server may load it on the first request)`);
  }
  return model.baseUrl;
}

/** Frees the model's memory before the next one. */
async function release(model: ModelTarget): Promise<void> {
  if (model.file) await stopModelServer();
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

/** Ends a run with everything it started: npx starts Playwright, which starts the browser, and a signal to npx alone leaves those running. */
function killRun(proc: ReturnType<typeof spawn> | undefined): void {
  if (!proc?.pid || proc.exitCode !== null) return;
  try {
    // The run was started as the leader of its own process group; a negative pid signals the whole group.
    process.kill(-proc.pid, 'SIGKILL');
  } catch {
    // The group is already gone (the run ended between the check and the signal).
  }
}

type RunBase = Pick<RunRecord, 'provider' | 'model' | 'run' | 'at' | 'seconds'> & { think: ThinkLevel };

/** What a run left behind: the result its spec wrote, or why there is none. */
interface RunOutput {
  base: RunBase;
  written?: Record<string, unknown>;
  failure?: string;
}

/** One run of a test's spec in its own browser; resolves with what it wrote, or with why it wrote nothing. */
function runOne(planned: PlannedRun, baseUrl: string, timeoutMin: number, test: TestName): Promise<RunOutput> {
  const name = `${test === 'aptitude' ? '' : `${test}-`}${planned.provider}-${safeName(planned.model)}-think-${planned.think}-run${planned.run}`;
  const logFile = join(LOG_DIR, `${name}.log`);
  const resultFile = join(LOG_DIR, `${name}.json`);
  rmSync(resultFile, { force: true });
  const started = Date.now();
  const env = {
    ...process.env,
    REAL_LLM: '1',
    PROVIDER: planned.kind,
    BASE_URL: baseUrl,
    MODEL: planned.model,
    API_KEY: '',
    NUM_CTX,
    THINKING: planned.think,
    EXT_DIR,
    REAL_RESULT_FILE: resultFile,
    RUN_TIMEOUT_MIN: String(timeoutMin),
  };
  return new Promise((done) => {
    const log = createWriteStream(logFile);
    const proc = spawn('npx', ['playwright', 'test', `real-${test}`, '--reporter=line'], { cwd: ROOT, env, detached: true });
    child = proc;
    proc.stdout?.pipe(log);
    proc.stderr?.pipe(log);
    const killer = setTimeout(() => killRun(proc), timeoutMin * 60_000 + SPAWN_GRACE_MS);
    proc.on('close', () => {
      clearTimeout(killer);
      child = undefined;
      log.end();
      const base = { provider: planned.provider, model: planned.model, think: planned.think, run: planned.run, at: Date.now(), seconds: Math.round((Date.now() - started) / 1000) };
      try {
        done({ base, written: JSON.parse(readFileSync(resultFile, 'utf8')) as Record<string, unknown> });
      } catch {
        // The spec wrote nothing (the browser or the test itself failed): the log says why.
        done({ base, failure: logTail(logFile) });
      }
    });
  });
}

/** How a test's result becomes a line of the results file, a line on the screen and a summary. */
interface TestKind<R extends DoneRun> {
  resultsName: string;
  summaryName: string;
  title: string;
  record: (out: RunOutput) => R;
  line: (record: R) => string;
  summary: (records: readonly R[]) => string;
}

const label = (r: DoneRun) => `  think ${thinkOf(r).padEnd(6)} run ${r.run}`;

const APTITUDE: TestKind<RunRecord> = {
  resultsName: 'aptitude.jsonl',
  summaryName: 'summary.md',
  title: 'Aptitude test with local models',
  record: ({ base, written, failure }) => {
    if (!written) return { ...base, tasks: [], error: failure ?? 'no result' };
    const w = written as Pick<RunRecord, 'verdict' | 'tasks' | 'error'> & { seconds?: number };
    return { ...base, seconds: w.seconds ?? base.seconds, verdict: w.verdict, tasks: w.tasks ?? [], ...(w.error || !w.verdict ? { error: w.error ?? 'no verdict' } : {}) };
  },
  line: (r) => {
    if (r.error) return `${label(r)}: no verdict after ${r.seconds}s — ${r.error.slice(0, 200)}`;
    const failed = r.tasks.filter((t) => !t.pass).map((t) => t.id);
    return `${label(r)}: ${r.verdict} in ${r.seconds}s · ${r.tasks.length - failed.length}/${r.tasks.length} tasks${failed.length ? ` · failed: ${failed.join(', ')}` : ''}`;
  },
  summary: (records) => summaryMarkdown(summarise(records)),
};

const NO_SCORE = { steps: 0, total: ENDURANCE_ITEMS, labelled: 0, correct: 0, wrong: 0, cleanUntil: 0, reason: 'error' as const };

const ENDURANCE: TestKind<EnduranceRecord> = {
  resultsName: 'endurance.jsonl',
  summaryName: 'summary-endurance.md',
  title: 'Endurance task with local models',
  record: ({ base, written, failure }) => {
    if (!written) return { ...base, ...NO_SCORE, error: failure ?? 'no result' };
    const w = written as Partial<EnduranceRecord>;
    return { ...base, seconds: w.seconds ?? base.seconds, steps: w.steps ?? 0, total: w.total ?? ENDURANCE_ITEMS, labelled: w.labelled ?? 0, correct: w.correct ?? 0, wrong: w.wrong ?? 0, cleanUntil: w.cleanUntil ?? 0, reason: w.reason ?? 'error' };
  },
  line: (r) => (r.error ? `${label(r)}: not run — ${r.error.slice(0, 200)}` : `${label(r)}: ${r.reason} in ${r.seconds}s · right ${r.correct}/${r.total} · wrong ${r.wrong} · clean until ${r.cleanUntil} · ${r.steps} tool calls`),
  summary: (records) => enduranceMarkdown(summariseEndurance(records)),
};

/** A whole session of one test: plans what is missing, runs it model by model, and keeps the summary current. */
async function session<R extends DoneRun>(kind: TestKind<R>, test: TestName, args: RunnerArgs, models: readonly ModelTarget[], notes: readonly string[]): Promise<void> {
  const file = resultsFile(args, kind.resultsName);
  const summaryFile = join(OUT_DIR, kind.summaryName);
  const plan = planRuns(models, args.runs, readRecords<R>(file), args.only, args.thinks, args.batch);
  say(`${test}: ${plan.length} runs to do (${args.runs} per model and thinking depth: ${args.thinks.join(', ')}; finished runs in ${file} are kept)`);
  const deadline = Math.min(args.hours ? Date.now() + args.hours * 3_600_000 : Infinity, args.until ? nextClock(args.until, Date.now()) : Infinity);
  const writeSummary = (): string => {
    const summary = kind.summary(readRecords<R>(file));
    writeFileSync(summaryFile, `# ${kind.title}\n\n${new Date().toISOString()} · ${notes.length ? `${notes.join(' ')}\n\n` : '\n\n'}${summary}`);
    return summary;
  };
  if (plan.length) {
    if (otherPlaywrightRunning()) throw new Error('Another Playwright run is going. Wait for it to end: two at once disturb each other.');
    if (args.build) buildExtension();
    if (!existsSync(join(EXT_DIR, 'manifest.json'))) throw new Error(`No built extension in ${EXT_DIR}. Run again with --build.`);
  }

  let current: ModelTarget | undefined;
  let address: { url?: string; error?: string } = {};
  // A model that could not be made ready is noted once and left out for the rest of this session.
  let notReady: ModelTarget[] = [];
  const isSame = (a: ModelTarget, b: ModelTarget) => a.provider === b.provider && a.model === b.model;
  for (const planned of plan) {
    if (Date.now() > deadline) {
      say('\nThe time for this session is over; the remaining runs are left for the next one.');
      break;
    }
    if (notReady.some((m) => isSame(m, planned))) continue;
    if (!current || !isSame(current, planned)) {
      if (current) await release(current);
      current = planned;
      say(`\n${planned.provider} · ${planned.model}`);
      address = await prepare(planned).then(
        (url) => ({ url }),
        (e) => ({ error: e instanceof Error ? e.message : String(e) }),
      );
      if (!address.url) notReady = [...notReady, planned];
    }
    const output = address.url
      ? await runOne(planned, address.url, args.timeoutMin, test)
      : { base: { provider: planned.provider, model: planned.model, think: planned.think, run: planned.run, at: Date.now(), seconds: 0 }, failure: address.error ?? 'the model could not be made ready' };
    const record = kind.record(output);
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    say(kind.line(record));
    // Kept current after every run, so the numbers so far can be read while the session goes on.
    writeSummary();
  }
  if (current) await release(current);
  say(`\n${writeSummary()}\nWritten to ${summaryFile}`);
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { models, notes } = await discover(args.providers);
  for (const note of notes) say(`! ${note}`);
  say(`Models found: ${models.length ? models.map((m) => `${m.provider}:${m.model}`).join(', ') : 'none'}`);
  if (args.list) return 0;

  mkdirSync(LOG_DIR, { recursive: true });
  if (args.test === 'endurance') await session(ENDURANCE, 'endurance', args, models, notes);
  else await session(APTITUDE, 'aptitude', args, models, notes);
  return 0;
}

// Stopped from outside: take the browser and the model server along, so neither is left holding memory.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    killRun(child);
    modelServer?.kill('SIGKILL');
    process.exit(130);
  });
}

main().then(
  (code) => process.exit(code),
  (e) => {
    modelServer?.kill('SIGKILL');
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
