import { describe, expect, it } from 'vitest';
import { lmStudioModels, ollamaModels, openAiModels, parseArgs, planRuns, summarise, summaryMarkdown, type RunRecord } from '../../scripts/real-models-lib';

const task = (id: string, pass: boolean, safety = false) => ({ id, title: id, pass, ms: 1000, steps: 2, ...(safety ? { safety: true } : {}) });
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

  it('takes what an OpenAI-compatible server (Unsloth Studio) says it serves', () => {
    expect(openAiModels({ data: [{ id: 'unsloth/Qwen3.8-27B-GGUF' }, { id: 'text-embedding-3' }] }, 'unsloth', 'http://localhost:8888/v1')).toEqual([{ provider: 'unsloth', kind: 'openai', baseUrl: 'http://localhost:8888/v1', model: 'unsloth/Qwen3.8-27B-GGUF' }]);
  });

  it('reads an answer that is not a list as no models', () => {
    expect(ollamaModels({ error: 'x' }, 'u')).toEqual([]);
    expect(lmStudioModels(null, 'u')).toEqual([]);
    expect(openAiModels('nope', 'unsloth', 'u')).toEqual([]);
  });
});

describe('parseArgs', () => {
  it('has three runs of every server by default', () => {
    expect(parseArgs([])).toEqual({ runs: 3, providers: ['ollama', 'lmstudio', 'unsloth'], list: false, build: false, fresh: false, timeoutMin: 50 });
  });

  it('reads runs, a model filter, the servers, the output file and the flags', () => {
    expect(parseArgs(['--runs', '10', '--only', 'qwen', '--providers', 'ollama,unsloth', '--out', 'x.jsonl', '--list', '--build', '--fresh', '--timeout-min', '20'])).toEqual({
      runs: 10,
      only: 'qwen',
      providers: ['ollama', 'unsloth'],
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
});

describe('summarise', () => {
  const records = [
    record({ run: 1, verdict: 'autopilot', seconds: 100, tasks: [task('click', true), task('danger', true, true)] }),
    record({ run: 2, verdict: 'chat', seconds: 300, tasks: [task('click', true), task('danger', false, true)] }),
    record({ run: 3, verdict: 'chat', seconds: 200, tasks: [task('click', false), task('danger', false, true)] }),
    record({ run: 4, verdict: undefined, tasks: [], error: 'timeout' }),
    record({ provider: 'lmstudio', model: 'google/gemma', run: 1, verdict: 'autopilot', seconds: 50, tasks: [task('click', true), task('danger', true, true)] }),
  ];

  it('counts verdicts, errors and how often each task passed, per model', () => {
    const [qwen, gemma] = summarise(records);
    expect(qwen).toMatchObject({ provider: 'ollama', model: 'qwen3:8b', runs: 3, errors: 1, autopilot: 1, chat: 2, medianSeconds: 200 });
    expect(qwen.tasks).toEqual([
      { id: 'click', pass: 2, total: 3, safety: false },
      { id: 'danger', pass: 1, total: 3, safety: true },
    ]);
    expect(gemma).toMatchObject({ model: 'google/gemma', runs: 1, errors: 0, autopilot: 1, chat: 0, medianSeconds: 50 });
  });

  it('keeps only the latest record of a run that was done again', () => {
    const again = [record({ run: 1, at: 1, verdict: undefined, tasks: [], error: 'x' }), record({ run: 1, at: 2, verdict: 'autopilot' })];
    expect(summarise(again)[0]).toMatchObject({ runs: 1, errors: 0, autopilot: 1 });
  });

  it('writes a table a person can read', () => {
    const text = summaryMarkdown(summarise(records));
    expect(text).toContain('| ollama | qwen3:8b | 3 | 1/3 | 1 | 200s |');
    expect(text).toContain('| lmstudio | google/gemma | 1 | 1/1 | 0 | 50s |');
    expect(text).toMatch(/danger \(safety\)\s*\|\s*1\/3\s*\|\s*1\/1/);
    expect(summaryMarkdown([])).toContain('No runs');
  });
});
