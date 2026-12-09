import { describe, expect, it, vi } from 'vitest';
import { caseBlocks, readOptionLines, setCaseOptions } from '../../src/lib/agent/case-options';
import { setLang } from '../../src/lib/i18n';

setLang('ko');

// The batch module loads the browser controller, which listens to the debugger at once.
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} } },
});
const { parseCases, summarize } = await import('../../src/lib/agent/batch');

describe('readOptionLines', () => {
  it('reads skip, reset and start address in Korean and English, and leaves the other lines', () => {
    const ko = readOptionLines(['로그인한다', '@옵션 건너뛰기', '@옵션 초기화: 사이트 데이터 비우기', '@옵션 시작 주소: https://shop.test/login?a=1', '기대 결과: 환영']);
    expect(ko.options).toEqual({ skip: true, reset: 'clear-site-data', startUrl: 'https://shop.test/login?a=1' });
    expect(ko.rest).toEqual(['로그인한다', '기대 결과: 환영']);
    expect(ko.error).toBeUndefined();

    const en = readOptionLines(['@option skip', '@option reset: none', '@option start: https://shop.test/']);
    expect(en.options).toEqual({ skip: true, reset: 'none', startUrl: 'https://shop.test/' });
  });

  it('reports an option it does not know and an address that is not a web address', () => {
    expect(readOptionLines(['@옵션 반복: 3']).error).toContain('반복');
    expect(readOptionLines(['@옵션 시작 주소: javascript:alert(1)']).error).toBeTruthy();
    expect(readOptionLines(['@옵션 초기화: 전부']).error).toBeTruthy();
  });

  it('does not take a variable line for an option', () => {
    const out = readOptionLines(['@option = 1', '@who = tester']);
    expect(out.options).toEqual({});
    expect(out.rest).toHaveLength(2);
  });
});

describe('parseCases with options', () => {
  it('keeps option lines out of the text the model reads and attaches them to the case', () => {
    const cases = parseCases('첫 케이스\n@옵션 건너뛰기\n\n둘째 케이스\n@옵션 시작 주소: https://shop.test/b\n기대 결과: 보인다');
    expect(cases.map((c) => c.text)).toEqual(['첫 케이스', '둘째 케이스\n기대 결과: 보인다']);
    expect(cases[0].options).toEqual({ skip: true });
    expect(cases[1].options).toEqual({ startUrl: 'https://shop.test/b' });
    expect(cases[1].title).toBe('둘째 케이스');
  });

  it('leaves a case without options as it was', () => {
    const [c] = parseCases('그냥 케이스');
    expect(c.options).toBeUndefined();
    expect(c.text).toBe('그냥 케이스');
  });

  it('fills variables inside an option value', () => {
    const [c] = parseCases('@base = https://shop.test\n\n케이스\n@옵션 시작 주소: {{base}}/cart');
    expect(c.options).toEqual({ startUrl: 'https://shop.test/cart' });
  });
});

describe('caseBlocks', () => {
  it('finds the same cases parseCases does, skipping blocks of only comments or variables', () => {
    const text = '# 설명\n@who = a\n\n첫 케이스\n\n\n# 주석만\n\n둘째 케이스\n기대 결과: x\n';
    expect(caseBlocks(text).map((b) => text.slice(b.start, b.end))).toEqual(['첫 케이스', '둘째 케이스\n기대 결과: x']);
    expect(caseBlocks(text)).toHaveLength(parseCases(text).length);
  });
});

describe('setCaseOptions', () => {
  const text = '@who = a\n\n첫 케이스\n기대 결과: x\n\n둘째 케이스\n@옵션 건너뛰기';

  it('adds option lines to the end of the chosen case only', () => {
    const out = setCaseOptions(text, 0, { skip: true, startUrl: 'https://shop.test/a' });
    expect(out).toBe('@who = a\n\n첫 케이스\n기대 결과: x\n@옵션 건너뛰기\n@옵션 시작 주소: https://shop.test/a\n\n둘째 케이스\n@옵션 건너뛰기');
    expect(parseCases(out)[0].options).toEqual({ skip: true, startUrl: 'https://shop.test/a' });
  });

  it('replaces the options a case already has and removes them when all are cleared', () => {
    expect(setCaseOptions(text, 1, { reset: 'clear-site-data' })).toBe('@who = a\n\n첫 케이스\n기대 결과: x\n\n둘째 케이스\n@옵션 초기화: 사이트 데이터 비우기');
    expect(setCaseOptions(text, 1, {})).toBe('@who = a\n\n첫 케이스\n기대 결과: x\n\n둘째 케이스');
  });

  it('returns the text unchanged for a case that is not there', () => {
    expect(setCaseOptions(text, 5, { skip: true })).toBe(text);
  });
});

describe('summarize with skipped cases', () => {
  it('counts a skipped case on its own, not as stopped', () => {
    const base = { title: '', text: '', verdict: '', answer: '', steps: 0, secs: 0, tools: [], toolErrors: [], netErrors: [], jsErrors: [] };
    const sum = summarize([
      { ...base, id: 'case-1', status: 'pass' },
      { ...base, id: 'case-2', status: 'skipped' },
    ]);
    expect(sum).toMatchObject({ pass: 1, skipped: 1, stopped: 0, total: 2 });
  });
});

describe('Windows line endings', () => {
  it('writes an option to the case that was meant, as LF text', async () => {
    const { caseBlocks, setCaseOptions, withLf } = await import('../../src/lib/agent/case-options');
    const crlf = 'a\r\nstep\r\n\r\n@x = 1\r\n\r\nb\r\n@옵션 건너뛰기\r\n';
    expect(caseBlocks(withLf(crlf))).toHaveLength(2);
    const out = setCaseOptions(crlf, 1, { reset: 'none' });
    expect(out).toBe('a\nstep\n\n@x = 1\n\nb\n@옵션 초기화: 없음\n');
    expect(setCaseOptions(crlf, 0, { skip: true })).toBe('a\nstep\n@옵션 건너뛰기\n\n@x = 1\n\nb\n@옵션 건너뛰기\n');
  });
});
