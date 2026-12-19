/**
 * The browser actions a run performed, recorded with what they targeted
 * (role, name, test id…) rather than the snapshot's throwaway [ref] numbers,
 * so a run can be replayed without a model: exported as a Playwright test.
 */
import type { ElementMeta } from '../browser/injected';
import { maskedUrl } from '../mask';
import { t } from '../i18n';
import { vaultKeyToEnvVar } from '../vault/store';
import { lookupUserReplacement } from '../mask/user-registry';
import { CASE_CHECK_TIMEOUT, type CaseCheck } from './case-checks';
import { loadAllArgs } from '../read/limits';

export interface Step {
  /**
   * identity: fill_identity ran with the profile named in value; never replayed without a model, never holds the values.
   * load_all: the page was scrolled to its end until it stopped growing (amount: round limit, seconds: time limit,
   * value 'up': toward the top for a page that grows upward, fromTop: it jumped to the top first).
   */
  action: 'click' | 'type' | 'select' | 'hover' | 'upload' | 'press' | 'scroll' | 'load_all' | 'goto' | 'back' | 'forward' | 'reload' | 'wait' | 'tab' | 'close_tab' | 'drag' | 'identity';
  target?: ElementMeta;
  /** drag: destination element when dragging to another ref. */
  toTarget?: ElementMeta;
  /** drag: relative offset when dragging by dx/dy. */
  dx?: number;
  dy?: number;
  /** reload: bypass cache. */
  hard?: boolean;
  value?: string;
  /** type: press Enter afterwards; wait: seconds. */
  submit?: boolean;
  double?: boolean;
  /** The action had a JavaScript dialog accepted. */
  dialog?: boolean;
  amount?: number;
  seconds?: number;
  /** load_all: jumped to the top before loading downward. */
  fromTop?: boolean;
  /** tab: the AI opened this URL in a new tab (opened) or switched to the tab named in value (T2), which showed this URL. */
  url?: string;
  opened?: boolean;
  /** type: the field takes a password, code or card number; the value is not recorded. */
  secret?: boolean;
  /** fill_saved: vault key name, exported as process.env.<KEY> in Playwright specs. */
  secretKey?: string;
  /** type: added to what the field held (clear: false) instead of replacing it. */
  append?: boolean;
  /** select: the chosen option's visible text (value holds its value attribute, when it has one). */
  label?: string;
}

/** A field whose typed value must not be written to logs, reports or exported scripts. */
export function isSecretField(el?: Pick<ElementMeta, 'inputType' | 'name' | 'hint'>): boolean {
  if (!el) return false;
  if (el.inputType === 'password') return true;
  return /password|passwd|passcode|비밀번호|암호|\bpin\b|\botp\b|one.?time|인증\s*번호|보안\s*코드|cvc|cvv|card.?number|카드\s*번호|secret|token|api.?key|주민(등록)?\s*번호|\bssn\b/i.test(`${el.name ?? ''} ${el.hint ?? ''}`);
}

/** What stands in for a secret value in labels and messages. */
export const MASK = '••••';

/** Values this short also occur as ordinary text ("1", "ok"); they are not looked for. */
const MIN_SECRET = 3;

/** Where the secrets occur in text, as [start, end) ranges, merged and in order. */
export function secretRanges(text: string, secrets: Iterable<string>): [number, number][] {
  const found: [number, number][] = [];
  for (const v of secrets) {
    if (v.length < MIN_SECRET) continue;
    // Email echoes may change case in either part, including in a form body.
    // Match the escaped literal so Unicode case folding keeps the original offsets.
    if (v.includes('@') || v.includes('%40')) {
      const literal = new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
      for (const match of text.matchAll(literal)) found.push([match.index, match.index + match[0].length]);
      continue;
    }
    for (let i = text.indexOf(v); i >= 0; i = text.indexOf(v, i + v.length)) found.push([i, i + v.length]);
  }
  found.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const r of found) {
    const last = out.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

/** text with the given ranges replaced: by the user's label for a value they listed to hide, else by MASK. */
export function applyMask(text: string, ranges: [number, number][] | undefined): string {
  if (!ranges?.length) return text;
  let out = '';
  let at = 0;
  for (const [a, b] of ranges) {
    if (a < at || b > text.length) continue;
    out += text.slice(at, a) + (lookupUserReplacement(text.slice(a, b)) ?? MASK);
    at = b;
  }
  return out + text.slice(at);
}

/** text with every occurrence of the secrets (values typed into password-like fields) replaced. */
export function maskSecrets(text: string, secrets: Iterable<string>): string {
  return applyMask(text, secretRanges(text, secrets));
}

function splitTrailingBrackets(raw: string): [url: string, trail: string] {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === ')' && (raw.slice(0, end).match(/\(/g)?.length ?? 0) < (raw.slice(0, end).match(/\)/g)?.length ?? 0)) {
      end--;
      continue;
    }
    if (ch === ']' && (raw.slice(0, end).match(/\[/g)?.length ?? 0) < (raw.slice(0, end).match(/\]/g)?.length ?? 0)) {
      end--;
      continue;
    }
    break;
  }
  return [raw.slice(0, end), raw.slice(end)];
}

// Parse each full URL before masking it, including IPv6 hosts and fragment credentials.
export function maskReportUrls(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>\x60]+/gi, (match) => {
    const [url, trail] = splitTrailingBrackets(match);
    return `${maskedUrl(url)}${trail}`;
  });
}

export interface ScriptCase {
  title: string;
  text: string;
  status: string;
  verdict: string;
  startUrl?: string;
  /** The tab the case started in (T1, T2…), when it may switch tabs. */
  startTab?: string;
  steps: Step[];
  checks?: CaseCheck[];
}

/** Playwright roles our snapshot roles map onto; others fall back to text locators. */
const ARIA: Record<string, string> = {
  button: 'button',
  link: 'link',
  textbox: 'textbox',
  searchbox: 'searchbox',
  checkbox: 'checkbox',
  radio: 'radio',
  combobox: 'combobox',
  slider: 'slider',
  image: 'img',
};

const q = (s: string) => JSON.stringify(s);
/** Ids like ":r3:", "mui-1042" or "ember512" change on every render. */
const GENERATED_ID = /^:|^(mui|ember|radix|headlessui|react-select|react-aria|chakra|downshift|ui-id)[-_:]?\d|\d{3,}/i;

/** The Playwright role of an element: inputs get the role their type implies (number → spinbutton). */
function ariaRole(el: ElementMeta): string | undefined {
  const type = el.inputType;
  if (el.tag === 'input' && type) {
    if (type === 'number') return 'spinbutton';
    if (type === 'search') return 'searchbox';
    if (type === 'range') return 'slider';
    if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'file'].includes(type)) return undefined;
  }
  return ARIA[el.role];
}

/** A locator for the element, inside the iframes it lives in. */
export function locatorFor(el: ElementMeta): { code: string; note?: string } {
  const loc = pageLocator(el);
  if (!el.frames?.length) return loc;
  const frames = el.frames.map((f) => `.frameLocator(${q(f)})`).join('');
  return { ...loc, code: loc.code.replace(/^page\./, `page${frames}.`) };
}

/** A locator for the element, preferring what survives UI changes: test ids, then role + name, then id/name, then text. */
function pageLocator(el: ElementMeta): { code: string; note?: string } {
  const attr = el.hintAttr;
  const hint = el.hint ?? '';
  // Several elements can share a name ("Add to cart" ×6) or even a test id; replay the one that was used.
  const nthName = el.nth != null ? `.nth(${el.nth})` : '';
  const nthHint = el.hintNth != null ? `.nth(${el.hintNth})` : '';
  if (attr === 'data-testid' && hint) return { code: `page.getByTestId(${q(hint)})${nthHint}` };
  if (attr && attr.startsWith('data-') && hint) return { code: `page.locator(${q(`[${attr}="${hint.replace(/"/g, '\\"')}"]`)})${nthHint}` };
  const role = ariaRole(el);
  const name = (el.name ?? '').trim();
  if (role && name && name.length <= 80) return { code: `page.getByRole(${q(role)}, { name: ${q(name)}, exact: true })${nthName}` };
  if (attr === 'id' && hint && !GENERATED_ID.test(hint)) return { code: `page.locator(${q(`#${CSS_escape(hint)}`)})` };
  if (attr === 'name' && hint) return { code: `page.locator(${q(`${el.tag ?? ''}[name="${hint.replace(/"/g, '\\"')}"]`)})${nthHint}` };
  if (role && !name) return { code: `page.getByRole(${q(role)}).nth(${el.nth ?? 0})`, note: t('이름 없는 요소: 로케이터를 확인하세요', 'unnamed element: check this locator') };
  if (el.tag === 'input' && el.inputType && !name) return { code: `page.locator(${q(`input[type="${el.inputType}"]`)}).nth(${el.nth ?? 0})`, note: t('이름 없는 요소: 로케이터를 확인하세요', 'unnamed element: check this locator') };
  if (name && name.length <= 80) return { code: `page.getByText(${q(name)}, { exact: true })${nthName}` };
  if (attr === 'id' && hint) return { code: `page.locator(${q(`#${CSS_escape(hint)}`)})`, note: t('자동 생성된 id일 수 있음', 'id may be generated') };
  return { code: `page.locator(${q(el.tag || '*')}).first()`, note: t('로케이터를 직접 적어주세요', 'write this locator yourself') };
}

function CSS_escape(s: string) {
  return s.replace(/([^\w-])/g, '\\$1');
}

/** One Playwright statement per step (the `await …;` line), with a trailing comment for shaky locators. */
export function stepToCode(s: Step): string {
  const el = s.target ? locatorFor(s.target) : undefined;
  const note = el?.note ? ` // ${el.note}` : '';
  const lines: string[] = [];
  if (s.dialog) lines.push(`page.once('dialog', (d) => d.accept());`);
  switch (s.action) {
    case 'goto':
      lines.push(`await page.goto(${q(s.value ?? '')});`);
      break;
    case 'back':
      lines.push('await page.goBack();');
      break;
    case 'forward':
      lines.push('await page.goForward();');
      break;
    case 'reload':
      lines.push('await page.reload();');
      break;
    case 'drag': {
      const to = s.toTarget ? locatorFor(s.toTarget) : undefined;
      if (to) {
        lines.push(`await ${el?.code ?? 'page.locator("*")'}.dragTo(${to.code});${note || (to.note ? ` // ${to.note}` : '')}`);
      } else {
        const dx = s.dx ?? 0;
        const dy = s.dy ?? 0;
        lines.push(`{ const box = await ${el?.code ?? 'page.locator("*")'}.boundingBox(); if (box) { await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + ${dx}, box.y + box.height / 2 + ${dy}, { steps: 8 }); await page.mouse.up(); } }${note}`);
      }
      break;
    }
    case 'close_tab': {
      const alias = q(s.value ?? '');
      lines.push(`if (tabs[${alias}]) { const closing = tabs[${alias}]; delete tabs[${alias}]; await closing.close(); if (page === closing) page = Object.values(tabs)[0] ?? first; }`);
      break;
    }
    case 'click':
      lines.push(`await ${el?.code ?? 'page.locator("*")'}.${s.double ? 'dblclick' : 'click'}();${note}`);
      break;
    case 'hover':
      lines.push(`await ${el?.code ?? 'page.locator("*")'}.hover();${note}`);
      break;
    case 'type': {
      const envVar = s.secretKey ? vaultKeyToEnvVar(s.secretKey) : 'BP_SECRET';
      if (s.append) {
        // Added to what was there: click into the field and type, as the run did, rather than fill() replacing it.
        lines.push(`await ${el?.code ?? 'page.locator("input")'}.click();${note}`);
        lines.push(
          s.secret
            ? `await page.keyboard.insertText(process.env.${envVar} ?? ''); // ${t(`입력값은 기록하지 않았습니다: ${envVar} 환경 변수로 넣으세요`, `the value was not recorded: pass it in the ${envVar} environment variable`)}`
            : `await page.keyboard.insertText(${q(s.value ?? '')});`,
        );
      } else if (s.secret) {
        lines.push(
          `await ${el?.code ?? 'page.locator("input")'}.fill(process.env.${envVar} ?? '');${note} // ${t(`입력값은 기록하지 않았습니다: ${envVar} 환경 변수로 넣으세요`, `the value was not recorded: pass it in the ${envVar} environment variable`)}`,
        );
      } else lines.push(`await ${el?.code ?? 'page.locator("input")'}.fill(${q(s.value ?? '')});${note}`);
      if (s.submit) lines.push(`await ${el?.code ?? 'page.locator("input")'}.press('Enter');`);
      break;
    }
    case 'select': {
      // The option that was chosen, by its value when it has one; the model may have typed only part of its text.
      const option = s.value ? `{ value: ${q(s.value)} }` : `{ label: ${q(s.label ?? '')} }`;
      const comment = s.value && s.label ? ` // ${s.label.replace(/\n/g, ' ')}` : '';
      lines.push(`await ${el?.code ?? 'page.locator("select")'}.selectOption(${option});${note || comment}`);
      break;
    }
    case 'upload':
      lines.push(`await ${el?.code ?? 'page.locator("input[type=file]")'}.setInputFiles(${q(s.value ?? '')});${note} // ${t('파일 경로를 맞춰주세요', 'adjust the file path')}`);
      break;
    case 'press':
      lines.push(`await page.keyboard.press(${q(s.value ?? 'Enter')});`);
      break;
    case 'scroll': {
      const px = s.amount ?? 600;
      const [dx, dy] = s.value === 'up' ? [0, -px] : s.value === 'left' ? [-px, 0] : s.value === 'right' ? [px, 0] : [0, px];
      lines.push(`await page.mouse.wheel(${dx}, ${dy});`);
      break;
    }
    case 'tab': {
      // `tabs` holds the page of every tab the test has used, so switching back finds the same page.
      const alias = q(s.value ?? '');
      const web = s.url && /^https?:/i.test(s.url) ? s.url : undefined;
      if (s.opened) {
        lines.push(`page = await page.context().newPage();`, `tabs[${alias}] = page;`);
        if (web) lines.push(`await page.goto(${q(web)});`);
      } else {
        lines.push(`if (!tabs[${alias}]) {`, `  tabs[${alias}] = await page.context().newPage();`);
        if (web) lines.push(`  await tabs[${alias}].goto(${q(web)});`);
        lines.push('}', `page = tabs[${alias}];`);
      }
      break;
    }
    case 'load_all': {
      // Scroll to the end until the height stops growing, like load_all (which also stops after two quiet rounds).
      const up = s.value === 'up';
      if (up) lines.push('// load_all upward: older content loads at the top (a chat history).');
      // Jumping straight to the bottom passes the top anyway: from_top needs nothing more here.
      else if (s.fromTop) lines.push('// load_all from the top of the page.');
      lines.push(...loadAllLoop(s, up));
      break;
    }
    case 'identity':
      lines.push(`// Identity details (profile ${q(s.value ?? '')}) were filled here from the vault; they are not exported. Fill the form in this step yourself.`);
      break;
    case 'wait':
      if (s.value) lines.push(`await expect(page.getByText(${q(s.value)}).first()).toBeVisible({ timeout: ${Math.round((s.seconds ?? 10) * 1000)} });`);
      else lines.push(`await page.waitForTimeout(${Math.round((s.seconds ?? 2) * 1000)});`);
      break;
  }
  return lines.join('\n');
}

/** The page's scroller, as load_all finds it: the tallest element that scrolls (a feed in a <div>), else the document. */
const FIND_SCROLLER =
  "const root = document.scrollingElement ?? document.documentElement; const el = [root, ...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 10 && (e === root || /(auto|scroll)/.test(getComputedStyle(e).overflowY))).sort((a, b) => b.scrollHeight - a.scrollHeight)[0] ?? root;";
/** How long each round waits for new rows after scrolling. */
const LOAD_ALL_ROUND_WAIT_MS = 3000;

/** load_all as a loop: scroll the scroller to its end, wait for it to grow, stop after two quiet rounds or the limits. */
function loadAllLoop(s: Step, up: boolean): string[] {
  const a = loadAllArgs({ max_rounds: s.amount, max_seconds: s.seconds });
  return [
    `for (let round = 0, last = -1, quiet = 0, until = Date.now() + ${a.maxSeconds * 1000}; round < ${a.maxRounds} && quiet < 2 && Date.now() < until; round++) {`,
    `  const height = await page.evaluate(() => { ${FIND_SCROLLER} el.scrollTo(0, ${up ? '0' : 'el.scrollHeight'}); return el.scrollHeight; });`,
    `  await page.waitForLoadState('networkidle').catch(() => {});`,
    `  // New rows come in after the scroll: wait a little for the scroller to grow.`,
    `  await page.waitForFunction((h) => { ${FIND_SCROLLER} return el.scrollHeight !== h; }, height, { timeout: ${LOAD_ALL_ROUND_WAIT_MS} }).catch(() => {});`,
    `  quiet = height === last ? quiet + 1 : 0;`,
    `  last = height;`,
    `}`,
  ];
}

function checkToCode(check: CaseCheck): string {
  const timeout = `{ timeout: ${CASE_CHECK_TIMEOUT} }`;
  if (JSON.stringify(check).includes(MASK)) {
    return `throw new Error(${q(t('마스킹한 검증값을 테스트 환경 변수로 연결하세요.', 'Supply the masked check using a test environment variable.'))});`;
  }
  switch (check.kind) {
    case 'text': return `await expect(page.locator('body')).toContainText(${q(check.value)}, { useInnerText: true, timeout: ${CASE_CHECK_TIMEOUT} });`;
    case 'url': return `await expect(page).toHaveURL(${q(check.value)}, ${timeout});`;
    case 'path': return `await expect(page).toHaveURL((url) => url.pathname + url.search + url.hash === ${q(check.value)}, ${timeout});`;
    case 'value': return `await expect(page.locator(${q(`css=${check.selector}`)})).toHaveValue(${q(check.value)}, ${timeout});`;
  }
}

/** A Playwright spec with one test per case, recorded actions and explicit checks. */
export function toPlaywright(cases: ScriptCase[], meta: { model: string; url?: string; startedAt: number }): string {
  const out: string[] = [];
  out.push(`// ${t('Palinurus가 기록한 실행', 'Recorded by Palinurus')} · ${new Date(meta.startedAt).toISOString()} · ${meta.model}`);
  out.push(`// ${t('기록된 동작과 명시적 검증을 옮긴 코드입니다. 자연어 기대 결과는 expect()로 추가하세요.', 'Recorded actions and explicit checks. Add expect() lines for natural-language expectations.')}`);
  out.push(`// npx playwright test ${t('<이 파일>', '<this file>')}`);
  out.push(`import { test, expect } from '@playwright/test';`);
  out.push('');
  out.push(`test.describe(${q(t('Palinurus 자동화', 'Palinurus automation'))}, () => {`);
  cases.forEach((c, i) => {
    const title = `${i + 1}. ${maskReportUrls(c.title)}`.replace(/\s+/g, ' ').trim();
    const multiTab = c.steps.some((st) => st.action === 'tab' || st.action === 'close_tab');
    if (multiTab) {
      out.push(`  test(${q(title)}, async ({ page: first }) => {`);
      out.push(`    let page = first;`);
      out.push(`    const tabs: Record<string, typeof page> = { ${q(c.startTab ?? 'T1')}: page };`);
    } else out.push(`  test(${q(title)}, async ({ page }) => {`);
    for (const line of maskReportUrls(c.text).split('\n')) out.push(`    // ${line}`);
    out.push(`    // ${t('기록 당시 결과', 'Result when recorded')}: ${c.status}${c.verdict ? ` · ${maskReportUrls(c.verdict)}` : ''}`);
    // A chat may have started on a new-tab or extension page; only web pages can be opened by the script.
    if (c.startUrl && /^https?:/i.test(c.startUrl)) out.push(`    await page.goto(${q(maskedUrl(c.startUrl))});`);
    if (!c.steps.length) out.push(`    // ${t('수행한 동작이 없습니다', 'no actions were performed')}`);
    for (const s of c.steps) for (const line of stepToCode(s).split('\n')) out.push(`    ${line}`);
    if (c.checks?.length) for (const check of c.checks) out.push(`    ${checkToCode(check)}`);
    else out.push(`    // TODO: expect(…)`);
    out.push('  });');
    if (i < cases.length - 1) out.push('');
  });
  out.push('});');
  out.push('');
  return out.join('\n');
}
