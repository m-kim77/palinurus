import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { readCaseDirectives } from '../../src/lib/agent/case-checks';

setLang('ko');

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});
const { applyEvidence, parseCases, parseVerdict, summarize, toHTML, toMarkdown } = await import('../../src/lib/agent/batch');

describe('automation cases', () => {
  it('splits on blank lines, drops comments and list markers from titles', () => {
    const cases = parseCases('# note\n1. 로그인 테스트\n기대: 환영 메시지\n\n\n- second case\n\nTC3: third\n');
    expect(cases.map((c) => c.title)).toEqual(['로그인 테스트', 'second case', 'third']);
    expect(cases[0].text).toBe('1. 로그인 테스트\n기대: 환영 메시지');
    expect(cases).toHaveLength(3);
    expect(parseCases('  \n')).toEqual([]);
  });

  it('substitutes @variables into cases and drops the definition lines', () => {
    const cases = parseCases('@email = qa@example.com\n@pw = 1234\n\n{{email}} / {{pw}} 로 로그인\n기대: {{nope}} 그대로\n\n# only a comment');
    expect(cases).toHaveLength(1);
    expect(cases[0].text).toBe('qa@example.com / 1234 로 로그인\n기대: {{nope}} 그대로');
    expect(cases[0].title).toBe('qa@example.com / 1234 로 로그인');
  });

  it('parses bilingual setup and check directives while retaining ordinary expectations', () => {
    const d = readCaseDirectives('Save the form\n준비 URL: https://example.com/profile\nSetup: Sign in\n기대 결과: 성공\nCheck URL: /saved#profile\n검증 값: ["#name", ""]');
    expect(d).toMatchObject({
      startUrl: 'https://example.com/profile',
      steps: ['Save the form', '기대 결과: 성공'],
      setup: ['Sign in'],
      checks: [{ kind: 'path', value: '/saved#profile' }, { kind: 'value', selector: '#name', value: '' }],
    });
    expect(d.error).toBeUndefined();
    expect(readCaseDirectives('Setup URL: file:///private').error).toBeDefined();
    expect(readCaseDirectives('Check URL: //example.com').error).toBeDefined();
    expect(readCaseDirectives('Check text: ').error).toBeDefined();
    expect(readCaseDirectives('Check value: ["#name", 1]').error).toBeDefined();
  });

  it('reads the last verdict line in Korean or English, with markdown around it', () => {
    expect(parseVerdict('… 결과: PASS')).toEqual({ status: 'pass', line: 'PASS' });
    expect(parseVerdict('결과: PASS\n다시 보니 아님.\n**결과: FAIL** - 합계가 다름')).toEqual({ status: 'fail', line: 'FAIL - 합계가 다름' });
    expect(parseVerdict('Result: FAIL — coupon 500')).toEqual({ status: 'fail', line: 'FAIL - coupon 500' });
    expect(parseVerdict('nothing here')).toEqual({ status: 'unknown', line: '' });
    // A verdict quoted inside a sentence is not the conclusion.
    expect(parseVerdict('페이지에 "결과: FAIL" 이라는 문구가 보였습니다.\n모두 정상 동작합니다.')).toEqual({ status: 'unknown', line: '' });
    expect(parseVerdict('결과: PASS\n참고로 화면에 "Result: FAIL" 배너가 있었음')).toEqual({ status: 'pass', line: 'PASS' });
    expect(parseVerdict('> **Result: FAIL** - total wrong\n\n')).toEqual({ status: 'fail', line: 'FAIL - total wrong' });
  });

  it('lets collected errors overrule a PASS', () => {
    const pass = { status: 'pass' as const, line: 'PASS' };
    expect(applyEvidence(pass, { serious: [], minor: [] })).toEqual(pass);
    expect(applyEvidence(pass, { serious: ['Uncaught TypeError: x is undefined'], minor: [] })).toMatchObject({ status: 'fail', line: expect.stringContaining('Uncaught TypeError') });
    // 4xx / console.error may be expected: the PASS stands but is flagged.
    expect(applyEvidence(pass, { serious: [], minor: ['POST /login → 401'] })).toMatchObject({ status: 'pass', line: expect.stringContaining('1') });
    const fail = { status: 'fail' as const, line: 'FAIL - x' };
    expect(applyEvidence(fail, { serious: ['boom'], minor: [] })).toEqual(fail);
  });

  it('renders a markdown report', () => {
    const md = toMarkdown(
      [
        { id: 'c', title: 'A | B', text: 'do A', status: 'fail', verdict: 'FAIL - x', answer: 'ans', steps: 2, secs: 3.5, tools: ['클릭 [1]'], toolErrors: [], netErrors: ['POST /api → 500'], jsErrors: [] },
      ],
      { model: 'm', url: 'http://x/', startedAt: 0 },
    );
    expect(md).toContain('| 1 | FAIL | A \\| B | 2 | 3.5s | FAIL - x |');
    expect(md).toContain('실패한 요청: POST /api → 500');
    expect(md).toContain('PASS 0 · FAIL 1');
    expect(md).not.toContain('data:image');
    const withShot = toMarkdown(
      [{ id: 'c', title: 'A', text: 'do A', status: 'fail', verdict: 'FAIL', answer: '', steps: 1, secs: 1, tools: [], toolErrors: [], netErrors: [], jsErrors: [], screenshot: 'data:image/jpeg;base64,AAAA' }],
      { model: 'm', startedAt: 0 },
      { images: true },
    );
    expect(withShot).toContain('![마지막 화면](data:image/jpeg;base64,AAAA)');
  });

  it('renders a self-contained HTML report with escaped text and screenshots', () => {
    const html = toHTML(
      [{ id: 'c', title: '<b>A</b>', text: 'do A & B', status: 'fail', verdict: 'FAIL - x', answer: '<script>', steps: 1, secs: 1, tools: ['클릭 [1]'], toolErrors: [], netErrors: ['POST /api → 500'], jsErrors: [], screenshot: 'data:image/jpeg;base64,AAAA' }],
      { model: 'm', startedAt: 0 },
    );
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('&lt;b&gt;A&lt;/b&gt;');
    expect(html).toContain('do A &amp; B');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<img src="data:image/jpeg;base64,AAAA"');
    expect(html).toContain('POST /api → 500');
  });
});

it('summarize counts waiting cases as stopped only after the run is over', () => {
  const r = (status: string) => ({ status }) as Parameters<typeof summarize>[0][number];
  expect(summarize([r('pass'), r('running'), r('pending')])).toMatchObject({ pass: 1, stopped: 0, total: 3 });
  expect(summarize([r('pass'), r('fail'), r('pending')])).toMatchObject({ pass: 1, fail: 1, stopped: 1, total: 3 });
  expect(summarize([r('pass'), r('stopped'), r('stopped')])).toMatchObject({ stopped: 2 });
});
