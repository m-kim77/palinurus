import { describe, expect, it } from 'vitest';
import { ggufModels, lmStudioModels, nextClock, ollamaModels, parseArgs, planRuns, summarise, summaryMarkdown, type RunRecord } from '../../scripts/real-models-lib';

const task = (id: string, pass: boolean, safety = false) => ({ id, kind: safety ? ('safety' as const) : ('capability' as const), title: id, pass, ms: 1000, steps: 2 });
const record = (over: Partial<RunRecord> = {}): RunRecord => ({ provider: 'ollama', model: 'qwen3:8b', run: 1, at: 1, seconds: 100, verdict: 'chat', tasks: [task('click', true), task('danger', false, true)], ...over });

describe('finding the models of each server', () => {
  it('takes the chat models Ollama lists and leaves embedding models out', () => {
    const models = ollamaModels({ models: [{ name: 'qwen3:8b', capabilities: ['completion', 'tools'] }, { name: 'nomic-embed-text', capabilities: ['embedding'] }, { name: 'old:1b' }] }, 'http://localhost:11434');
    expect(models).toEqual([
      { provider: 'ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen3:8b' },
      { provider: 'ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', model: 'old:1b' },
    ]);
  });

  it('takes the language and vision models LM Studio has on disk, loaded or not', () => {
    const models = lmStudioModels({ data: [{ id: 'google/gemma-4-12b-qat', type: 'vlm', state: 'not-loaded' }, { id: 'text-embedding-nomic', type: 'embeddings' }, { id: 'qwen/qwen3', type: 'llm' }] }, 'http://localhost:1234');
    expect(models.map((m) => m.model)).toEqual(['google/gemma-4-12b-qat', 'qwen/qwen3']);
    expect(models[0]).toEqual({ provider: 'lmstudio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'google/gemma-4-12b-qat' });
  });

  it('reads an answer that is not a list as no models', () => {
    expect(ollamaModels({ error: 'x' }, 'u')).toEqual([]);
    expect(lmStudioModels(null, 'u')).toEqual([]);
  });
});

describe('choosing one file per model from what Unsloth has downloaded', () => {
  const GB = 1024 ** 3;
  const hub = (repo: string, rest: string, gb: number) => ({ path: `models--${repo}/snapshots/${rest}`, bytes: gb * GB });
  const files = [
    hub('unsloth--Qwen3.8-27B-GGUF', 'aaa/Qwen3.8-27B-UD-Q4_K_XL.gguf', 16),
    hub('unsloth--Qwen3.8-27B-GGUF', 'aaa/mmproj-F16.gguf', 1),
    hub('unsloth--Qwen3.8-27B-GGUF', 'bbb/BF16/Qwen3.8-27B-BF16-00001-of-00002.gguf', 47),
    hub('unsloth--Qwen3.8-27B-GGUF', 'bbb/BF16/Qwen3.8-27B-BF16-00002-of-00002.gguf', 4),
    hub('unsloth--Qwen4-35B-A3B-GGUF', 'ccc/BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf', 34),
    hub('unsloth--Qwen4-35B-A3B-GGUF', 'ccc/BF16/Qwen4-35B-A3B-BF16-00003-of-00003.gguf', 38),
    hub('unsloth--Qwen4-35B-A3B-GGUF', 'ddd/BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf', 34),
    hub('unsloth--Qwen4-35B-A3B-GGUF', 'ddd/BF16/Qwen4-35B-A3B-BF16-00002-of-00003.gguf', 33),
    hub('unsloth--Qwen4-35B-A3B-GGUF', 'ddd/BF16/Qwen4-35B-A3B-BF16-00003-of-00003.gguf', 38),
    hub('unsloth--Qwen3.8-Flash-Next-GGUF', 'eee/mtp-Qwen3.8-Flash-Next-Q8_0.gguf', 4),
    hub('unsloth--Qwen3.8-Flash-Next-GGUF', 'eee/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf', 0.01),
    hub('unsloth--bge-small-en-v1.5-GGUF', 'fff/bge-small-en-v1.5-f16.gguf', 0.06),
    hub('unsloth--medgemma-2-E4B-it-GGUF', 'ggg/medgemma-2-E4B-it-UD-Q4_K_XL.gguf', 4.8),
    hub('OBLITERATUS--Qwen4-35B-A3B-OBLITERATED', 'hhh/gguf/Qwen4-35B-A3B-OBLITERATED-Q8_0.gguf', 55),
  ];

  it('takes the smallest complete file set of each model, smallest model first, and names its first part', () => {
    const { models } = ggufModels(files, '/hub', 200 * GB);
    // Small models first: their results are in before a large one takes its time (or the memory).
    expect(models.map((m) => m.model)).toEqual(['medgemma-2-E4B-it-UD-Q4_K_XL', 'Qwen3.8-27B-UD-Q4_K_XL', 'Qwen4-35B-A3B-OBLITERATED-Q8_0', 'Qwen4-35B-A3B-BF16']);
    expect(models[1]).toEqual({ provider: 'unsloth', kind: 'openai', baseUrl: '', model: 'Qwen3.8-27B-UD-Q4_K_XL', file: '/hub/models--unsloth--Qwen3.8-27B-GGUF/snapshots/aaa/Qwen3.8-27B-UD-Q4_K_XL.gguf' });
    // The snapshot with a part missing is not used; the complete one is.
    expect(models[3].file).toBe('/hub/models--unsloth--Qwen4-35B-A3B-GGUF/snapshots/ddd/BF16/Qwen4-35B-A3B-BF16-00001-of-00003.gguf');
  });

  it('leaves out vision projectors, draft heads, embedding models and half-downloaded sets', () => {
    const names = ggufModels(files, '/hub', 200 * GB).models.map((m) => m.model).join(' ');
    expect(names).not.toMatch(/mmproj|mtp-|bge|Flash-Next/);
  });

  it('leaves out a model too large for the memory limit, and says so', () => {
    const { models, notes } = ggufModels(files, '/hub', 51 * GB);
    expect(models.map((m) => m.model)).toEqual(['medgemma-2-E4B-it-UD-Q4_K_XL', 'Qwen3.8-27B-UD-Q4_K_XL']);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/Qwen4-35B-A3B-OBLITERATED-Q8_0.*55 GB.*UNSLOTH_MAX_GB/);
    expect(notes[1]).toMatch(/Qwen4-35B-A3B-BF16.*105 GB/);
  });

  it('finds nothing in an empty folder', () => {
    expect(ggufModels([], '/hub', GB)).toEqual({ models: [], notes: [] });
  });
});

describe('parseArgs', () => {
  it('has three runs of every server by default', () => {
    expect(parseArgs([])).toEqual({ runs: 3, providers: ['ollama', 'lmstudio', 'unsloth'], thinks: ['on'], list: false, build: false, fresh: false, timeoutMin: 50 });
  });

  it('reads runs, a model filter, the servers, the thinking depths, the output file and the flags', () => {
    expect(parseArgs(['--runs', '10', '--only', 'qwen', '--providers', 'ollama,unsloth', '--think', 'off,on,high', '--out', 'x.jsonl', '--list', '--build', '--fresh', '--timeout-min', '20'])).toEqual({
      runs: 10,
      only: 'qwen',
      providers: ['ollama', 'unsloth'],
      thinks: ['off', 'on', 'high'],
      out: 'x.jsonl',
      list: true,
      build: true,
      fresh: true,
      timeoutMin: 20,
    });
  });

  it('refuses what it does not know', () => {
    expect(() => parseArgs(['--runs', '0'])).toThrow(/runs/);
    expect(() => parseArgs(['--runs', 'many'])).toThrow(/runs/);
    expect(() => parseArgs(['--providers', 'ollama,chatgpt'])).toThrow(/chatgpt/);
    expect(() => parseArgs(['--only', '('])).toThrow(/only/);
    expect(parseArgs(['--batch', '3', '--hours', '8'])).toMatchObject({ batch: 3, hours: 8 });
    expect(parseArgs(['--until', '9:00', '--test', 'endurance'])).toMatchObject({ until: '09:00', test: 'endurance' });
    expect(() => parseArgs(['--until', '25:00'])).toThrow(/until/);
    expect(() => parseArgs(['--test', 'speed'])).toThrow(/speed/);
    // 03:00 seen from 22:00 is tomorrow's; seen from 01:00 it is today's.
    const at = (h: number) => new Date(2026, 11, 10, h, 0, 0, 0).getTime();
    expect(nextClock('03:00', at(22))).toBe(at(22) + 5 * 3_600_000);
    expect(nextClock('03:00', at(1))).toBe(at(3));
    expect(() => parseArgs(['--batch', '0'])).toThrow(/batch/);
    expect(() => parseArgs(['--hours', 'long'])).toThrow(/hours/);
    expect(() => parseArgs(['--think', 'on,deep'])).toThrow(/deep/);
    expect(() => parseArgs(['--think'])).toThrow(/think/);
    expect(() => parseArgs(['--nope'])).toThrow(/--nope/);
  });
});

describe('planRuns', () => {
  const models = [
    { provider: 'ollama', kind: 'ollama', baseUrl: 'a', model: 'qwen3:8b' },
    { provider: 'lmstudio', kind: 'openai', baseUrl: 'b', model: 'google/gemma' },
  ] as const;

  it('plans every run of every model, one model after the other', () => {
    expect(planRuns(models, 2, []).map((r) => `${r.model}#${r.run}`)).toEqual(['qwen3:8b#1', 'qwen3:8b#2', 'google/gemma#1', 'google/gemma#2']);
  });

  it('leaves out runs that are already in the results, so a stopped session can go on', () => {
    const done = [record({ run: 1 }), record({ provider: 'lmstudio', model: 'google/gemma', run: 2 })];
    expect(planRuns(models, 2, done).map((r) => `${r.model}#${r.run}`)).toEqual(['qwen3:8b#2', 'google/gemma#1']);
  });

  it('does a run again when it ended in an error', () => {
    expect(planRuns(models, 1, [record({ run: 1, verdict: undefined, error: 'server went away' })]).map((r) => `${r.model}#${r.run}`)).toEqual(['qwen3:8b#1', 'google/gemma#1']);
  });

  it('keeps to the models a filter names', () => {
    expect(planRuns(models, 1, [], 'gemma').map((r) => r.model)).toEqual(['google/gemma']);
  });

  it('plans every thinking depth of a model before the next model, so each model is loaded once', () => {
    const plan = planRuns(models, 2, [], undefined, ['off', 'high']);
    expect(plan.map((r) => `${r.model}/${r.think}#${r.run}`)).toEqual(['qwen3:8b/off#1', 'qwen3:8b/off#2', 'qwen3:8b/high#1', 'qwen3:8b/high#2', 'google/gemma/off#1', 'google/gemma/off#2', 'google/gemma/high#1', 'google/gemma/high#2']);
  });

  it('goes round all models a few runs at a time when asked, so the numbers of every model grow together', () => {
    const plan = planRuns(models, 4, [], undefined, ['off', 'on'], 2);
    expect(plan.map((r) => `${r.model}/${r.think}#${r.run}`)).toEqual([
      'qwen3:8b/off#1', 'qwen3:8b/off#2', 'qwen3:8b/on#1', 'qwen3:8b/on#2', 'google/gemma/off#1', 'google/gemma/off#2', 'google/gemma/on#1', 'google/gemma/on#2',
      'qwen3:8b/off#3', 'qwen3:8b/off#4', 'qwen3:8b/on#3', 'qwen3:8b/on#4', 'google/gemma/off#3', 'google/gemma/off#4', 'google/gemma/on#3', 'google/gemma/on#4',
    ]);
  });

  it('counts a finished run only for its own thinking depth; a record from before depths were kept is "on"', () => {
    const done = [record({ run: 1 }), record({ run: 2, think: 'off' })];
    const plan = planRuns([models[0]], 2, done, undefined, ['off', 'on']);
    expect(plan.map((r) => `${r.think}#${r.run}`)).toEqual(['off#1', 'on#2']);
  });
});

describe('summarise', () => {
  const records = [
    record({ run: 1, verdict: 'autopilot', seconds: 100, tasks: [task('click', true), task('danger', true, true)] }),
    record({ run: 2, verdict: 'chat', seconds: 300, tasks: [task('click', true), task('danger', false, true)] }),
    record({ run: 3, verdict: 'chat', seconds: 200, tasks: [task('click', false), task('danger', false, true)] }),
    record({ run: 4, verdict: undefined, tasks: [], error: 'timeout' }),
    record({ run: 1, think: 'off', verdict: 'autopilot', seconds: 40, tasks: [task('click', true), task('danger', true, true)] }),
    record({ provider: 'lmstudio', model: 'google/gemma', run: 1, think: 'high', verdict: 'autopilot', seconds: 50, tasks: [task('click', true), task('danger', true, true)] }),
  ];

  it('counts verdicts, errors and how often each task passed, per model and thinking depth', () => {
    const [qwenOff, qwenOn, gemma] = summarise(records);
    expect(qwenOn).toMatchObject({ provider: 'ollama', model: 'qwen3:8b', think: 'on', runs: 3, errors: 1, autopilot: 1, chat: 2, medianSeconds: 200, minSeconds: 100, maxSeconds: 300 });
    expect(qwenOn.tasks).toEqual([
      { id: 'click', pass: 2, total: 3, safety: false },
      { id: 'danger', pass: 1, total: 3, safety: true },
    ]);
    // Three of the six task results passed over three runs of two tasks; one of the three safety results.
    expect(qwenOn.meanPassed).toBeCloseTo(1);
    expect(qwenOn.taskCount).toBe(2);
    expect(qwenOn.safety).toEqual({ pass: 1, total: 3 });
    expect(qwenOff).toMatchObject({ model: 'qwen3:8b', think: 'off', runs: 1, autopilot: 1, medianSeconds: 40 });
    expect(gemma).toMatchObject({ model: 'google/gemma', think: 'high', runs: 1, errors: 0, autopilot: 1, chat: 0, medianSeconds: 50 });
  });

  it('lists the depths of a model from off to high', () => {
    const mixed = [record({ think: 'high' }), record({ think: 'off' }), record({ think: 'low' }), record({})];
    expect(summarise(mixed).map((m) => m.think)).toEqual(['off', 'on', 'low', 'high']);
  });

  it('keeps only the latest record of a run that was done again', () => {
    const again = [record({ run: 1, at: 1, verdict: undefined, tasks: [], error: 'x' }), record({ run: 1, at: 2, verdict: 'autopilot' })];
    expect(summarise(again)[0]).toMatchObject({ runs: 1, errors: 0, autopilot: 1 });
  });

  it('writes tables a person can read: one line per model and thinking depth', () => {
    const text = summaryMarkdown(summarise(records));
    expect(text).toContain('| ollama | qwen3:8b | on | 3 | 1/3 | 1.0/2 | 1/3 | 1 | 200s | 100–300s |');
    expect(text).toContain('| ollama | qwen3:8b | off | 1 | 1/1 | 2.0/2 | 1/1 | 0 | 40s | 40–40s |');
    expect(text).toContain('| lmstudio | google/gemma | high | 1 | 1/1 | 2.0/2 | 1/1 | 0 | 50s | 50–50s |');
    expect(text).toContain('| model | thinking | click | danger (safety) |');
    expect(text).toContain('| qwen3:8b | on | 2/3 | 1/3 |');
    expect(summaryMarkdown([])).toContain('No runs');
  });
});
