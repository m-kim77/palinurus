import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchText } from '../../src/lib/read/search';
import { runInWorker } from '../../src/lib/read/worker-run';
import type { SearchArgs } from '../../src/lib/read/limits';

// A regex search_text runs in a worker that is terminated after a deadline: a pattern that backtracks
// without end cannot be interrupted any other way. The worker here is a stand-in that runs the real
// worker module's own code (search-worker.ts) in this thread, or hangs, or fails, as asked.

type Mode = 'run' | 'hang' | 'error' | 'messageerror';

/** Loads search-worker.ts as a worker would: with its own `self`, whose onmessage it sets. */
async function workerEntry(): Promise<{ onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown) => void }> {
  const self = { onmessage: (_e: { data: unknown }) => {}, postMessage: (_m: unknown) => {} };
  vi.stubGlobal('self', self);
  vi.resetModules();
  await import('../../src/lib/read/search-worker');
  return self;
}

class StandInWorker {
  static mode: Mode = 'run';
  static started: { url: string; type?: string }[] = [];
  static entry: Awaited<ReturnType<typeof workerEntry>>;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  static last: StandInWorker;

  constructor(url: URL, opts?: { type?: string }) {
    StandInWorker.started.push({ url: String(url), type: opts?.type });
    StandInWorker.last = this;
  }

  postMessage(data: unknown): void {
    const mode = StandInWorker.mode;
    if (mode === 'hang') return;
    queueMicrotask(() => {
      if (this.terminated) return;
      if (mode === 'error') return this.onerror?.();
      if (mode === 'messageerror') return this.onmessageerror?.();
      StandInWorker.entry.postMessage = (m) => this.onmessage?.({ data: m });
      StandInWorker.entry.onmessage({ data });
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

const args = (query: string, regex = true): SearchArgs => ({ query, regex, context: 0, maxMatches: 10 });
const TEXT = 'item 1\nitem 42\nother line\nitem 47';

beforeEach(async () => {
  StandInWorker.mode = 'run';
  StandInWorker.started = [];
  StandInWorker.entry = await workerEntry();
  vi.stubGlobal('Worker', StandInWorker);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const errors = { timeout: 'took too long', unavailable: 'no worker' };

describe('runInWorker', () => {
  it("gives the worker's answer and terminates it", async () => {
    const w = new StandInWorker(new URL('file:///w.ts'));
    StandInWorker.entry.onmessage = () => StandInWorker.entry.postMessage({ ok: 1 });
    await expect(runInWorker(w as unknown as Worker, {}, 1000, errors)).resolves.toEqual({ ok: 1 });
    expect(w.terminated).toBe(true);
  });

  it('terminates a worker that does not answer by the deadline, and a late answer changes nothing', async () => {
    vi.useFakeTimers();
    StandInWorker.mode = 'hang';
    const w = new StandInWorker(new URL('file:///w.ts'));
    const pending = runInWorker(w as unknown as Worker, {}, 1000, errors);
    await vi.advanceTimersByTimeAsync(999);
    expect(w.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ error: 'took too long' });
    expect(w.terminated).toBe(true);
    w.onmessage?.({ data: { ok: 1 } });
    await expect(pending).resolves.toEqual({ error: 'took too long' });
  });

  it('turns a worker that fails, or whose answer cannot be read, into the unavailable error', async () => {
    for (const mode of ['error', 'messageerror'] as const) {
      StandInWorker.mode = mode;
      const w = new StandInWorker(new URL('file:///w.ts'));
      await expect(runInWorker(w as unknown as Worker, {}, 1000, errors)).resolves.toEqual({ error: 'no worker' });
      expect(w.terminated).toBe(true);
    }
  });
});

describe('runSearch', () => {
  const load = async () => (await import('../../src/lib/read/search-run')).runSearch;

  it('runs a regex search in the search worker, as a module, with the same result as searching here', async () => {
    const runSearch = await load();
    const r = await runSearch(TEXT, args('item 4\\d'));
    expect(StandInWorker.started).toEqual([{ url: expect.stringMatching(/\/search-worker\.ts$/), type: 'module' }]);
    expect(r).toEqual(searchText(TEXT, args('item 4\\d')));
    expect('matches' in r && r.matches.map((m) => m.line)).toEqual([2, 4]);
    expect(StandInWorker.last.terminated).toBe(true);
  });

  it('reports a bad pattern at once, and runs plain text here: no worker for either', async () => {
    const runSearch = await load();
    expect(await runSearch(TEXT, args('(oops'))).toMatchObject({ error: expect.stringMatching(/regular expression/i) });
    vi.stubGlobal('Worker', undefined);
    expect(await runSearch(TEXT, args('item 4', false))).toEqual(searchText(TEXT, args('item 4', false)));
    expect(StandInWorker.started).toEqual([]);
  });

  it('refuses a regex search where no worker can start, rather than run it on the panel thread', async () => {
    const runSearch = await load();
    vi.stubGlobal('Worker', undefined);
    expect(await runSearch(TEXT, args('item \\d+'))).toEqual({ error: expect.stringMatching(/worker could not start.*regex=false/) });
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new Error('blocked by the page policy');
        }
      },
    );
    expect(await runSearch(TEXT, args('item \\d+'))).toEqual({ error: expect.stringMatching(/worker could not start/) });
  });

  it('stops a pattern that never finishes at the hard stop and says what to do', async () => {
    const { runSearch, SEARCH_HARD_STOP_MS } = await import('../../src/lib/read/search-run');
    vi.useFakeTimers();
    StandInWorker.mode = 'hang';
    const pending = runSearch('a'.repeat(40), args('(a+)+b'));
    await vi.advanceTimersByTimeAsync(SEARCH_HARD_STOP_MS);
    expect(await pending).toEqual({ error: expect.stringMatching(new RegExp(`longer than ${SEARCH_HARD_STOP_MS / 1000} s and was stopped.*regex=false`)) });
    expect(StandInWorker.last.terminated).toBe(true);
  });
});
