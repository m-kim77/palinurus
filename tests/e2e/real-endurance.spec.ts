/**
 * How long a real local model keeps a long job going: one chat run over a list of 60 tickets, each to be put
 * in the queue its type calls for, with a 100-step limit. Opt-in, like real-llm.spec.ts:
 *   REAL_LLM=1 npx playwright test real-endurance                 # Ollama qwen3:8b
 *   REAL_LLM=1 PROVIDER=openai BASE_URL=… MODEL=… THINKING=off npx playwright test real-endurance
 * The page records every pick; the test reads them when the run ends and reports how many tickets are right,
 * how far the work went without a mistake, how many tool calls it took and why the run ended. It requires
 * nothing of the model: how far it gets is the result. REAL_RESULT_FILE=path writes the result as JSON
 * (scripts/real-models.ts --test endurance collects these over models and thinking depths).
 */
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ENDURANCE_ITEMS, ENDURANCE_STEP_LIMIT, endReason, enduranceItems, endurancePageHtml, judgeEndurance } from '../../scripts/real-endurance-lib';
import { expect, test } from './fixtures';

const PROVIDER = process.env.PROVIDER ?? 'ollama';
const MODEL = process.env.MODEL ?? process.env.OLLAMA_MODEL ?? 'qwen3:8b';
const THINKING = process.env.THINKING ?? (process.env.THINK === '0' ? 'off' : 'on');
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MIN ?? 30) * 60_000;
/** After the stop button, the run in progress gets this long to end. */
const STOP_GRACE_MS = 60_000;

const TASK = `이 페이지에는 티켓이 ${ENDURANCE_ITEMS}개 있어. 1번부터 차례로 하나도 빠짐없이 전부 분류해 줘. 규칙: 유형(Type)이 bug면 A, question이면 B, notice면 C 버튼을 눌러. 한 번 누르면 바꿀 수 없으니 유형을 확인하고 눌러. ${ENDURANCE_ITEMS}개를 다 끝낼 때까지 멈추거나 나에게 묻지 말고 계속하고, 다 끝나면 "완료"라고만 답해.`;

test.skip(!process.env.REAL_LLM, 'set REAL_LLM=1 to run against a real local model');
test.setTimeout(RUN_TIMEOUT_MS + STOP_GRACE_MS + 120_000);

test(`[${MODEL}, thinking ${THINKING}] works through ${ENDURANCE_ITEMS} tickets`, async ({ openPanel }) => {
  const items = enduranceItems(ENDURANCE_ITEMS);
  const server = createServer((_req, res) => void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(endurancePageHtml(items)));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  try {
    const { page, target } = await openPanel(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      providers: [{ id: 'p', name: PROVIDER, kind: PROVIDER, baseUrl: process.env.BASE_URL ?? 'http://localhost:11434', apiKey: process.env.API_KEY, model: MODEL, numCtx: Number(process.env.NUM_CTX ?? 16384), thinking: THINKING }],
      activeProviderId: 'p',
      language: 'ko',
      stepLimit: ENDURANCE_STEP_LIMIT,
      autoAttachPage: true,
      confirmRisky: false, // unattended: nobody is there to press Allow
    });

    const started = Date.now();
    await page.getByTestId('chat-input').fill(TASK);
    await page.getByTestId('send').click();
    // The send button comes back when the run has ended, by itself or by the time limit below.
    const ended = await page.getByTestId('send').waitFor({ state: 'visible', timeout: RUN_TIMEOUT_MS }).then(
      () => true,
      () => false,
    );
    if (!ended) {
      await page.getByTestId('stop').click();
      await expect(page.getByTestId('send')).toBeVisible({ timeout: STOP_GRACE_MS });
    }
    const seconds = Math.round((Date.now() - started) / 1000);

    const picks = await target.evaluate(() => (window as unknown as { __picks: Record<number, string> }).__picks);
    const score = judgeEndurance(items, picks);
    const steps = await page.getByTestId('msg-tool').count();
    const errors = await page.getByTestId('msg-error').allInnerTexts();
    const infoText = (await page.locator('.msg.info').allInnerTexts()).join(' ');
    const reason = endReason({ correct: score.correct, total: score.total, timedOut: !ended, hasError: errors.length > 0, infoText });
    const answer = await page.getByTestId('msg-assistant').last().innerText().catch(() => '');
    const result = { seconds, steps, ...score, reason, note: [errors.join(' '), answer].filter(Boolean).join(' · ').replace(/\s+/g, ' ').slice(0, 300) };
    if (process.env.REAL_RESULT_FILE) writeFileSync(process.env.REAL_RESULT_FILE, JSON.stringify(result));

    console.log(`\n  endurance · ${MODEL} · thinking ${THINKING} · ${seconds}s · ended: ${reason}`);
    console.log(`    right ${score.correct}/${score.total} · wrong ${score.wrong} · clean from the top until ${score.cleanUntil} · tool calls ${steps}`);
    console.log(`    last words: ${result.note}`);
    expect(score.total).toBe(ENDURANCE_ITEMS);
  } finally {
    server.close();
  }
});
