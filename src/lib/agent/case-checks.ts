import { t } from '../i18n';

export type CaseCheck =
  | { kind: 'text' | 'url' | 'path'; value: string }
  | { kind: 'value'; selector: string; value: string };

export const CASE_CHECK_TIMEOUT = 5000;

const DIRECTIVE = /^\s*(준비 URL|setup URL|준비|setup|검증 문구|check text|검증 URL|check URL|검증 값|check value)\s*[:：]\s*(.*)$/i;

function webUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url;
  } catch { /* not an absolute URL */ }
}

export function readCaseDirectives(text: string) {
  const checks: CaseCheck[] = [];
  const setup: string[] = [];
  const steps: string[] = [];
  let startUrl: string | undefined;
  let error: string | undefined;

  for (const line of text.split('\n')) {
    const directive = DIRECTIVE.exec(line);
    if (!directive) {
      steps.push(line);
      continue;
    }
    const label = directive[1];
    const value = directive[2].trim();
    const invalid = (hint: string) => { error ??= `${label}: ${hint}`; };
    switch (label.toLowerCase()) {
      case '준비 url':
      case 'setup url': {
        const url = webUrl(value);
        if (startUrl || !url) invalid(t('HTTP(S) 주소를 한 줄만 지정하세요.', 'Specify one HTTP(S) URL.'));
        else startUrl = url.href;
        break;
      }
      case '준비':
      case 'setup':
        if (value) setup.push(value);
        else invalid(t('실행할 준비 단계를 적으세요.', 'Enter a setup step to perform.'));
        break;
      case '검증 문구':
      case 'check text':
        if (value) checks.push({ kind: 'text', value });
        else invalid(t('페이지에서 찾을 문구를 적으세요.', 'Enter text to find on the page.'));
        break;
      case '검증 url':
      case 'check url': {
        const url = webUrl(value);
        if (url) checks.push({ kind: 'url', value: url.href });
        else if (/^\/(?![/\\])/.test(value)) {
          const path = new URL(value, 'https://example.invalid');
          checks.push({ kind: 'path', value: `${path.pathname}${path.search}${path.hash}` });
        } else invalid(t('HTTP(S) 주소 또는 /로 시작하는 경로를 적으세요.', 'Enter an HTTP(S) URL or a path starting with /.'));
        break;
      }
      case '검증 값':
      case 'check value': {
        let pair: unknown;
        try { pair = JSON.parse(value); } catch { /* show the format below */ }
        if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[0].trim() && typeof pair[1] === 'string') {
          checks.push({ kind: 'value', selector: pair[0].trim(), value: pair[1] });
        } else invalid(t('형식은 ["CSS 선택자", "기대값"]입니다.', 'Use ["CSS selector", "expected value"].'));
        break;
      }
    }
  }

  return { startUrl, setup, steps, checks, error };
}

/** Serialized by chrome.scripting, so keep all DOM checks self-contained. */
export function matchesCaseCheck(check: CaseCheck): boolean | 'selector' {
  switch (check.kind) {
    case 'url': return location.href === check.value;
    case 'path': return location.pathname + location.search + location.hash === check.value;
    case 'text': {
      const normalize = (s: string) => s.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ');
      return !!document.body && normalize(document.body.innerText).includes(normalize(check.value));
    }
    case 'value': {
      let matches: NodeListOf<Element>;
      try { matches = document.querySelectorAll(check.selector); } catch { return 'selector'; }
      const el = matches[0];
      return matches.length === 1 && (
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
      ) && el.value === check.value;
    }
  }
}
