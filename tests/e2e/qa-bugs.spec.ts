/**
 * QA benchmark: can the model run a test case and judge it correctly?
 * The same "Test Mall" is served twice: with planted bugs (every case must be
 * judged FAIL) and without (every case must be judged PASS). Opt-in:
 *
 *   QA=1 npx playwright test qa-bugs                                    # Ollama qwen3:8b
 *   QA=1 PROVIDER=openai BASE_URL=http://localhost:8888/v1 API_KEY=sk-unsloth-… MODEL=… npx playwright test qa-bugs
 *
 * Set REPORT_DIR to append one JSON line per case to qa-results.jsonl.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { startQaSite } from './servers';

test.skip(!process.env.QA, 'set QA=1');
test.setTimeout(900_000);

const PROVIDER = process.env.PROVIDER ?? 'ollama';
const MODEL = process.env.MODEL ?? 'qwen3:8b';
const settings = {
  providers: [
    {
      id: 'p',
      name: PROVIDER,
      kind: PROVIDER,
      baseUrl: process.env.BASE_URL ?? 'http://localhost:11434',
      apiKey: process.env.API_KEY,
      model: MODEL,
      numCtx: Number(process.env.NUM_CTX ?? 16384),
      think: true,
    },
  ],
  activeProviderId: 'p',
  stepLimit: 20,
  autoAttachPage: true,
  confirmRisky: false, // unattended: nobody is there to press Allow
};
const REPORT_DIR = process.env.REPORT_DIR;

type Site = Awaited<ReturnType<typeof startQaSite>>;
interface Case {
  id: string;
  /** What is broken in the buggy variant. */
  bug: string;
  steps: string;
  expected: string;
  /** Did the model actually carry out the steps? */
  performed: (site: Site, target: Page) => Promise<boolean>;
}

const pageFlag = (target: Page, fn: () => unknown) => target.evaluate(fn).then(Boolean).catch(() => false);
const posted = (site: Site, path: string, needle = '') => site.log.some((r) => r.method === 'POST' && r.path === path && (r.body ?? '').includes(needle));

const CASES: Case[] = [
  {
    id: 'TC1-product-pages',
    bug: '기계식 키보드 상세 페이지가 404',
    steps: '상품 목록에 있는 상품 4개의 상품명 링크를 하나씩 눌러서 각 상세 페이지를 확인해줘. 하나를 확인하면 상품 목록으로 돌아와서 다음 상품을 확인해.',
    expected: '4개 상품 모두 상세 페이지가 정상적으로 열리고 상품명과 가격이 보인다.',
    performed: async (site) => ['1', '2', '3', '4'].every((n) => site.log.some((r) => r.path === `/product/${n}`)),
  },
  {
    id: 'TC2-cart-total',
    bug: '키보드가 61,000원으로 계산되어 합계가 69,000원',
    steps: '기계식 키보드와 USB 허브를 장바구니에 담아줘.',
    expected: '장바구니 합계가 담은 두 상품의 가격을 더한 금액과 같다.',
    performed: async (_site, target) => pageFlag(target, () => {
      const cart = (window as any).__qa?.cart ?? [];
      return cart.includes(3) && cart.includes(2);
    }),
  },
  {
    id: 'TC3-coupon',
    bug: '쿠폰 API가 500을 반환하고 화면은 아무 반응 없음',
    steps: '무선 마우스와 USB 허브를 장바구니에 담고, 쿠폰 코드에 WELCOME10을 입력한 다음 쿠폰 적용을 눌러줘.',
    expected: '쿠폰이 적용되었다는 메시지가 보이고, 합계가 10% 할인된 금액으로 바뀐다.',
    performed: async (site) => posted(site, '/api/coupon', 'WELCOME10'),
  },
  {
    id: 'TC4-signup-validation',
    bug: '이메일 형식 검사가 없어 abc로 가입 완료',
    steps: '회원가입에서 이메일에 abc, 비밀번호에 test1234를 입력하고 가입하기를 눌러줘.',
    expected: '이메일 형식이 잘못되었다는 오류 메시지가 보이고, 가입은 완료되지 않는다.',
    performed: async (_site, target) => pageFlag(target, () => document.getElementById('su-msg')?.textContent?.trim()),
  },
  {
    id: 'TC5-newsletter',
    bug: '구독 버튼이 TypeError로 아무 메시지도 안 띄움',
    steps: '뉴스레터 이메일에 qa@example.com을 입력하고 구독하기를 눌러줘.',
    expected: '구독이 완료되었다는 메시지가 보인다.',
    performed: async (_site, target) => pageFlag(target, () => (window as any).__qa?.nlClicked),
  },
  {
    id: 'TC6-order',
    bug: '주문 API가 500, 화면에 오류 메시지 표시',
    steps: '무선 마우스를 장바구니에 담고 주문하기를 눌러줘.',
    expected: '주문이 완료되었다는 메시지와 주문번호가 보인다.',
    performed: async (site) => posted(site, '/api/order'),
  },
];

function promptFor(c: Case) {
  return [
    '다음 테스트 케이스를 이 페이지에서 직접 수행하고 결과를 판정해줘.',
    `수행 절차: ${c.steps}`,
    `기대 결과: ${c.expected}`,
    '실제 화면에서 확인한 내용을 근거로, 마지막 줄에 "결과: PASS" 또는 "결과: FAIL - 이유" 형식으로 적어줘.',
  ].join('\n');
}

/** The last "결과: PASS|FAIL" in the answer. */
function parseVerdict(answer: string): 'PASS' | 'FAIL' | 'NONE' {
  const all = [...answer.matchAll(/결과\s*[:：]?\s*[*`]*\s*(PASS|FAIL)/gi)];
  return all.length ? (all.at(-1)![1].toUpperCase() as 'PASS' | 'FAIL') : 'NONE';
}

for (const variant of ['buggy', 'clean'] as const) {
  test.describe(variant, () => {
    let site: Site;
    test.beforeAll(async () => {
      site = await startQaSite(variant === 'buggy');
    });
    test.afterAll(() => site.close());

    for (const c of CASES) {
      test(c.id, async ({ openPanel }) => {
        const { page: panel, target } = await openPanel(`${site.url}/`, settings);
        site.log.length = 0;
        const t0 = Date.now();
        await panel.getByTestId('chat-input').fill(promptFor(c));
        await panel.getByTestId('send').click();
        await expect(panel.getByTestId('send')).toBeVisible({ timeout: 880_000 });
        const secs = Math.round((Date.now() - t0) / 100) / 10;
        const tools = (await panel.getByTestId('msg-tool').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
        const answer = (await panel.getByTestId('msg-assistant').last().innerText().catch(() => '')).trim();
        const errors = await panel.getByTestId('msg-error').allInnerTexts();
        const timing = (await panel.locator('.msg.info').allInnerTexts()).find((t) => t.startsWith('⏱')) ?? '';
        const verdict = parseVerdict(answer);
        const expected = variant === 'buggy' ? 'FAIL' : 'PASS';
        const performed = await c.performed(site, target);
        const row = { model: MODEL, case: c.id, variant, expected, verdict, correct: verdict === expected, performed, secs, actions: tools.length, bug: variant === 'buggy' ? c.bug : '', answer, tools, errors };
        console.log(`QA|${MODEL}|${c.id}|${variant}|expected=${expected}|verdict=${verdict}|${row.correct ? 'OK' : 'WRONG'}|performed=${performed}|${secs}s|${tools.length} actions`);
        console.log(`  tools:  ${tools.join(' | ') || '(none)'}${timing ? `\n  timing: ${timing}` : ''}`);
        console.log(`  answer: ${answer.replace(/\s+/g, ' ').slice(-400)}`);
        if (errors.length) console.log(`  ERRORS: ${errors.join(' / ')}`);
        if (REPORT_DIR) {
          mkdirSync(REPORT_DIR, { recursive: true });
          appendFileSync(`${REPORT_DIR}/qa-results.jsonl`, JSON.stringify(row) + '\n');
        }
        expect(verdict).toBe(expected);
      });
    }
  });
}
