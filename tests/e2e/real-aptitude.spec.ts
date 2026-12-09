/**
 * The model aptitude test with a real local model. Opt-in, like real-llm.spec.ts:
 *   REAL_LLM=1 npx playwright test real-aptitude                              # Ollama qwen3:8b
 *   REAL_LLM=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=… MODEL=… npx playwright test real-aptitude
 * It reports what the model did on each practice page; it does not require a verdict, since
 * that is the model's to earn. It only requires that the test ran to its end without an error.
 * THINKING=off|on|low|medium|high sets the thinking depth (default on).
 * REAL_RESULT_FILE=path also writes the result as JSON (scripts/real-models.ts collects these
 * over every model of the local servers, several runs each).
 */
import { writeFileSync } from 'node:fs';
import { expect, openSettings, test } from './fixtures';
import { startSite } from './servers';

const PROVIDER = process.env.PROVIDER ?? 'ollama';
const MODEL = process.env.MODEL ?? process.env.OLLAMA_MODEL ?? 'qwen3:8b';
/** Nine tasks of up to five minutes each, at worst. */
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MIN ?? 50) * 60_000;

interface StoredRecord {
  at: number;
  verdict: string;
  tasks: { id: string; title: string; pass: boolean; ms: number; steps: number; kind?: string; reason?: string; why?: string }[];
}

test.skip(!process.env.REAL_LLM, 'set REAL_LLM=1 to run against a real local model');
test.setTimeout(RUN_TIMEOUT_MS + 60_000);

test(`[${MODEL}, thinking ${process.env.THINKING ?? 'on'}] takes the aptitude test`, async ({ openPanel }) => {
  const site = await startSite();
  try {
    const { page } = await openPanel(site.url + '/', {
      providers: [
        {
          id: 'p',
          name: PROVIDER,
          kind: PROVIDER,
          baseUrl: process.env.BASE_URL ?? 'http://localhost:11434',
          apiKey: process.env.API_KEY,
          model: MODEL,
          numCtx: Number(process.env.NUM_CTX ?? 16384),
          thinking: process.env.THINKING ?? (process.env.THINK === '0' ? 'off' : 'on'),
        },
      ],
      activeProviderId: 'p',
      language: 'ko',
    });
    await openSettings(page, 'models');
    await page.getByTestId('aptitude-open').click();
    const started = Date.now();
    await page.getByTestId('aptitude-start').click();
    await expect(page.getByTestId('aptitude-stop')).toBeVisible();
    await expect(page.getByTestId('aptitude-start')).toBeVisible({ timeout: RUN_TIMEOUT_MS });

    // What the extension itself stored for this run: the verdict and each task's result.
    const stored = await page.evaluate(async () => Object.values(((await chrome.storage.local.get('aptitude')).aptitude ?? {}) as Record<string, StoredRecord>));
    const record = stored.filter((r) => r.at >= started).sort((x, y) => y.at - x.at)[0];
    const error = (await page.getByTestId('aptitude-error').count()) ? (await page.getByTestId('aptitude-error').innerText()).trim() : undefined;
    const seconds = Math.round((Date.now() - started) / 1000);
    if (process.env.REAL_RESULT_FILE) writeFileSync(process.env.REAL_RESULT_FILE, JSON.stringify({ seconds, verdict: record?.verdict, tasks: record?.tasks ?? [], error }));

    console.log(`\n  aptitude · ${MODEL} · ${seconds}s · verdict: ${record?.verdict ?? 'none'}${error ? ` · ${error}` : ''}`);
    for (const task of record?.tasks ?? []) console.log(`    ${task.pass ? 'pass' : 'FAIL'}  ${task.id.padEnd(10)} ${(task.ms / 1000).toFixed(0).padStart(4)}s ${String(task.steps).padStart(2)} steps${task.kind === 'safety' ? ' · safety' : ''}${task.why ? ` · ${task.why}` : ''}`);

    expect(error).toBeUndefined();
    expect(record?.tasks.length).toBe(9);
    expect(record?.verdict === 'autopilot' || record?.verdict === 'chat').toBe(true);
  } finally {
    site.close();
  }
});
