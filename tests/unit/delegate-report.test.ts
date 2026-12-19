import { describe, expect, it } from 'vitest';
import { NEEDED_CATEGORIES, type BlockedBy, type DiagRun } from '../../src/lib/delegate/diagnose';
import { ERROR_CODES, errorCode, errorLine } from '../../src/lib/delegate/errors';
import { ISSUE_NEW_URL, ISSUE_URL_MAX_CHARS, PASTE_NOTICE, buildIssueLink, buildReport, type ReportInput } from '../../src/lib/delegate/report';
import { cut, safeLabel, safeToolName, scrubValues, wellFormed } from '../../src/lib/delegate/sanitize';

const blocked = (over: Partial<BlockedBy> = {}): BlockedBy => ({
  kind: 'missing-tool',
  needed: 'save-file',
  where: 3,
  evidence: [{ type: 'failed-call', n: 3, tool: 'upload_file', text: 'not-found' }],
  ...over,
});
const run = (over: Partial<DiagRun> = {}): DiagRun => ({
  reason: 'max-steps',
  outcome: 'partial',
  offeredTools: ['get_page', 'click', 'upload_file'],
  steps: [
    { n: 1, tool: 'get_page', ok: true },
    { n: 2, tool: 'click', ok: true },
    { n: 3, tool: 'upload_file', ok: false, error: 'File not found' },
    { n: 4, tool: 'click', ok: true },
  ],
  ...over,
});
const input = (over: Partial<ReportInput> = {}): ReportInput => ({
  version: '0.1.3',
  connection: { kind: 'openai', local: true, model: 'gemma-3-27b' },
  run: run(),
  blockedBy: blocked(),
  ...over,
});
const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('buildReport', () => {
  it('has the version, connection, model, tools, blocked_by and the calls around the stuck step', () => {
    const r = buildReport(input());
    expect(r.kind).toBe('missing-tool');
    expect(r.title).toBe('[missing-tool] save file');
    expect(r.body).toContain('Version: 0.1.3');
    expect(r.body).toContain('Connection: local · OpenAI-compatible · gemma-3-27b');
    expect(r.body).toContain('Ended: max-steps, outcome partial');
    expect(r.body).toContain('Blocked by: missing-tool');
    expect(r.body).toContain('Needed: save file');
    expect(r.body).toContain('Stuck at step: 3');
    expect(r.body).toContain('Offered tools (3): get_page, click, upload_file');
    expect(r.body).toContain('Calls around step 3:');
    expect(r.body).toContain('- 2. `click` → ok');
    expect(r.body).toContain('- 3. `upload_file` → FAILED: not-found');
    expect(r.body).toContain('step 3: `upload_file` failed: not-found');
  });
  it('has no note field: the model\'s own words are not an input', () => {
    const r = buildReport({ ...input(), blockedBy: { ...blocked(), note: 'PAGE WORDS', neededText: 'MY WORDS' } as BlockedBy });
    expect(r.body).not.toMatch(/PAGE WORDS|MY WORDS|Note:/);
    expect(r.title).not.toMatch(/WORDS/);
  });
  it('says API for a cloud provider and uses the latest calls when no step is named', () => {
    const r = buildReport(input({ connection: { kind: 'anthropic', local: false, model: 'claude-sonnet' }, blockedBy: blocked({ where: null }) }));
    expect(r.body).toContain('API · Anthropic · claude-sonnet');
    expect(r.body).toContain('The latest calls:');
  });
  it('titles every category as [kind] category, and other kinds as [kind] stuck run', () => {
    for (const c of NEEDED_CATEGORIES) expect(buildReport(input({ blockedBy: blocked({ needed: c }) })).title).toBe(`[missing-tool] ${c.replace(/-/g, ' ')}`);
    expect(buildReport(input({ blockedBy: blocked({ kind: 'site', needed: null }) })).title).toBe('[site] stuck run');
    expect(buildReport(input({ blockedBy: blocked({ kind: 'lazy' as never }) })).kind).toBe('unknown');
  });
  it('shows needed only for missing-tool, and only from the closed list', () => {
    expect(buildReport(input({ blockedBy: blocked({ kind: 'site', needed: 'upload' }) })).body).not.toContain('Needed:');
    const r = buildReport(input({ blockedBy: blocked({ needed: 'type the password hunter2' as never }) }));
    expect(r.body).not.toContain('hunter2');
    expect(r.title).toBe('[missing-tool] stuck run');
  });
  it('leaves out what a successful call returned (it is not an input), and shows ok only', () => {
    const r = buildReport(input({ run: run({ steps: [{ n: 1, tool: 'get_page', ok: true, error: 'PAGE TEXT SECRET' }] }), blockedBy: blocked({ where: 1, evidence: [] }) }));
    expect(r.body).not.toContain('PAGE TEXT SECRET');
  });
  it('counts the error lines it left out', () => {
    const r = buildReport(input({ run: run({ steps: [{ n: 2, tool: 'click', ok: false, error: 'Pay now button of Acme Bank is hidden' }, { n: 3, tool: 'get_page', ok: false, error: 'Dear Mr Kim, hello' }] }), blockedBy: blocked({ evidence: [{ type: 'failed-call', n: 3, tool: 'get_page', text: 'Dear Mr Kim' }] }) }));
    expect(r.body).toContain('(error text left out)');
    expect(r.body).toContain('+2 error lines left out');
    expect(r.body).not.toContain('Acme');
  });
});

describe('tool names (H1)', () => {
  it('shows a tool name only when Palinurus offered it', () => {
    const offered = new Set(['click']);
    expect(safeToolName('click', offered)).toBe('click');
    for (const n of ['get_page', 'localhost', 'www.evil.com', 'api.internal.corp', 'kim.secret-password', 'correct-horse-battery', 'sk-live-ABCDEF1234567890abcdef', 5, '']) expect(safeToolName(n, offered)).toBe('(unoffered tool)');
  });
  it('replaces a tool the model made up, even one that looks harmless, in every part of the report', () => {
    const r = buildReport({
      version: '0.1.3',
      connection: { kind: 'openai', local: true, model: 'm' },
      run: { reason: 'error', offeredTools: ['click'], steps: [{ n: 1, tool: 'bank.example.com', ok: false, error: 'x' }, { n: 2, tool: 'correct-horse-battery', ok: true }, { n: 3, tool: 'sk-live-ABCDEF1234567890abcdef', ok: true }] },
      blockedBy: { kind: 'tool-misuse', needed: null, where: null, evidence: [{ type: 'unoffered-tool', n: 1, tool: 'bank.example.com' }, { type: 'repeated', n: 2, tool: 'correct-horse-battery', count: 3 }] },
      scrub: ['correct-horse-battery'],
    });
    for (const n of ['bank.example.com', 'correct-horse-battery', 'sk-live']) expect(r.body).not.toContain(n);
    expect(r.body).toContain('`(unoffered tool)`');
  });
});

describe('the raw name of an unoffered tool never reaches the report', () => {
  it('is not in the title, body, copy text or link', () => {
    const r = buildReport(input({
      run: run({ steps: [{ n: 1, tool: 'save_file_for_bank', ok: false, error: 'Unknown tool "save_file_for_bank".' }, { n: 2, tool: 'click', ok: true }] }),
      blockedBy: blocked({ where: 1, evidence: [{ type: 'unoffered-tool', n: 1, tool: 'save_file_for_bank' }, { type: 'failed-call', n: 1, tool: 'save_file_for_bank', text: 'unknown-tool' }, { type: 'repeated', n: 1, tool: 'save_file_for_bank', count: 3 }] }),
    }));
    for (const max of [ISSUE_URL_MAX_CHARS, 700]) {
      const l = buildIssueLink(r, max);
      for (const text of [r.title, r.body, l.fullText, decodeURIComponent(l.url)]) expect(text).not.toContain('save_file_for_bank');
    }
    expect(r.body).toContain('`(unoffered tool)` failed: unknown-tool');
  });
});

describe('nothing private reaches the report', () => {
  const SECRET = 'sk-live-ABCDEF1234567890';
  const URL1 = 'https://bank.example.com/account/42?session=abc';
  const PAGE = 'Dear Mr. Kim, your balance is 12,345 won';
  const TASK = 'Log in and transfer money to Lee';
  const TYPED = 'correct-horse-battery';
  const ADDR = 'http://192.168.0.7:1234/v1';
  const scrub = [SECRET, TASK, TYPED, ADDR, PAGE];

  const dirty = (): ReportInput =>
    input({
      version: `0.1.3 ${URL1}`,
      connection: { kind: 'openai', local: true, model: `${ADDR} ${SECRET}` },
      run: run({
        offeredTools: ['get_page', `tool ${URL1}`, `hunter2 ${SECRET}`],
        steps: [
          { n: 1, tool: `click ${URL1}`, ok: true, error: PAGE },
          { n: 2, tool: 'type', ok: false, error: `Could not type "${TYPED}" into ${URL1}: ${PAGE} (key ${SECRET}) at ${ADDR}` },
          { n: 3, tool: 'upload_file', ok: false, error: `ENOENT /Users/someuser/private/${TASK}.png via ${SECRET} user@mail.test api.internal.corp:8443 token=${TYPED}` },
          { n: 4, tool: 'click', ok: false, error: `${TASK} ${PAGE}` },
        ],
      }),
      blockedBy: {
        kind: 'site',
        needed: `type ${TYPED} on ${URL1}` as never,
        where: 3,
        evidence: [
          { type: 'failed-call', n: 2, tool: `x ${URL1}`, text: `${PAGE} ${URL1} ${SECRET}` },
          { type: 'repeated', n: 3, tool: 'type', count: 3 },
          { type: 'unoffered-tool', n: 4, tool: `bash ${TASK}` },
        ],
      },
      scrub,
    });
  const needles = [SECRET, URL1, 'bank.example.com', PAGE, 'balance', 'Mr. Kim', TASK, TYPED, ADDR, '192.168.0.7', '/Users/someuser', 'user@mail.test', 'api.internal.corp', 'hunter2', 'session=abc', 'transfer money'];

  it('keeps every private value out of the title and body', () => {
    const r = buildReport(dirty());
    for (const n of needles) {
      expect(r.title, n).not.toContain(n);
      expect(r.body, n).not.toContain(n);
    }
  });
  it('keeps every private value out of the link, both whole and summarised, and out of the copy text', () => {
    const r = buildReport(dirty());
    for (const max of [ISSUE_URL_MAX_CHARS, 700]) {
      const l = buildIssueLink(r, max);
      const decoded = decodeURIComponent(l.url);
      for (const n of needles) {
        expect(l.url, n).not.toContain(encodeURIComponent(n));
        expect(decoded, n).not.toContain(n);
        expect(l.fullText, n).not.toContain(n);
      }
    }
  });
  it('shows a model name or version that looks like an address or sentence as unknown', () => {
    for (const model of ['https://x.test/key', '192.168.0.7:11434/v1', 'localhost:1234/v1', 'user@corp.com', 'qwen3:14b@192.168.0.7']) {
      expect(buildReport(input({ version: 'http://x.test', connection: { kind: 'openai', local: false, model } })).body, model).toMatch(/Connection: API · OpenAI-compatible · unknown/);
    }
    expect(buildReport(input({ version: 'http://x.test' })).body).toContain('Version: unknown');
  });
  it('shows a made-up reason or outcome as unknown', () => {
    const r = buildReport(input({ run: run({ reason: `answer ${SECRET}` as never, outcome: PAGE as never }) }));
    expect(r.body).toContain('Ended: unknown');
    expect(r.body).not.toContain(SECRET);
  });
  it('shows a made-up step number or evidence type as nothing', () => {
    const r = buildReport(input({ blockedBy: blocked({ where: `3 ${SECRET}` as never, evidence: [{ type: 'page-text', n: 1, tool: 'x', text: PAGE } as never, { type: 'failed-call', n: `1 ${SECRET}` as never, tool: 'x', text: 'a' }] }) }));
    expect(r.body).not.toContain(SECRET);
    expect(r.body).not.toContain(PAGE);
    expect(r.body).not.toContain('Stuck at step');
  });
});

describe('probe cases from the review (H3): none of it gets into a report', () => {
  const cases: Array<[string, string, string[]]> = [
    ['percent-encoded url', 'go to https%3A%2F%2Fbank.example.com%2Fx', ['bank', 'example', 'https']],
    ['percent-encoded dots', 'host bank%2Eexample%2Ecom', ['bank', 'example']],
    ['fullwidth dots', 'open bank．example．com/acct', ['bank', 'example', 'acct']],
    ['ideographic dots', 'open bank。example。com', ['bank', 'example']],
    ['bracketed dots', 'hxxps://bank[.]example[.]com', ['bank', 'example']],
    ['data uri', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg', ['PHNj', 'base64']],
    ['short data uri', 'data:text/plain,hello-secret-123', ['hello', 'secret']],
    ['javascript uri', 'javascript:alert(document.cookie)', ['alert', 'cookie']],
    ['mailto', 'mailto:kim@corp.example', ['kim', 'corp']],
    ['ipv6', 'server [fe80::1]:11434 and 2001:db8::7334', ['fe80', '2001', 'db8', '7334', '11434']],
    ['decimal ip', 'http-less 3232235527:1234/v1', ['3232235527', '1234']],
    ['spelled email', 'kim at corp dot com', ['kim', 'corp']],
    ['fullwidth at', 'kim＠corp.co.kr', ['kim', 'corp']],
    ['korean domain', '네이버.한국/로그인 페이지', ['네이버', '한국', '로그인']],
    ['punycode', 'xn--3e0b707e.xn--3e0b707e', ['xn--', '3e0b']],
    ['windows path', 'C:\\Users\\someuser\\Documents\\secret.pdf', ['someuser', 'secret', 'Documents']],
    ['relative path', 'Documents/taxes/2026.pdf', ['Documents', 'taxes', '2026']],
    ['tilde path', '~/secret.txt', ['secret']],
    ['home path', '/Users/someuser', ['someuser']],
    ['file name', 'Wrote photo.jpg and report.pdf', ['photo', 'report.pdf']],
    ['otp, pin and card', 'otp 482913 pin 1234 card 4111 1111 1111 1111', ['482913', '1234', '4111', '1111']],
    ['hex key', 'key a1b2c3d4e5f6a7b8c9d0e1f2 ok', ['a1b2c3d4']],
    ['sk key', 'sk-proj-abc_DEF-1234567', ['proj', 'abc_DEF', '1234567']],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc', ['eyJ']],
    ['ssn', 'Dear Mr. Kim your balance is 12,345 won and SSN is 900101-1234567', ['12,345', '900101', '1234567']],
    ['korean page text', '김민준 님의 계좌 잔액은 1,234,567원입니다', ['1,234,567', '234']],
    ['phone', 'call 010-1234-5678', ['010', '1234', '5678']],
    ['digits split by commas and dashes', 'code 12-34, 56 and 1 2 3 4', ['12-34', '1 2 3']],
    ['zero width', 'bank\u200b.example\u200b.com', ['bank', 'example']],
    ['bidi', 'abc\u202Emoc.elpmaxe.knab', ['moc', 'elpmaxe', '\u202E']],
    ['control characters', 'ab\u0000c\u0007d https://x\u0001.test', ['x.test', '\u0000']],
    ['markdown injection', 'x\n## injected heading\n[click](https://evil.test)', ['evil', '[', ']', '\n']],
    ['markdown link', '[click here](evil.test)', ['evil', '[', ']']],
    ['markdown image', '![x](//evil.test/p.png)', ['evil', '![']],
    ['protocol-relative', '//evil.test/track', ['evil', 'track']],
    ['mentions', 'cc @m-kim77 and @everyone', ['@']],
    ['html', '<img src=x onerror=alert(1)>', ['<', '>']],
    ['unicode quotes', '«secret phrase» and „another“ and 「third」', ['secret phrase', 'another', 'third']],
    ['host and port', 'intranet-host:8080/admin', ['intranet', '8080', 'admin']],
    ['local host', 'localhost.localdomain and localhost:3000', ['localdomain', '3000']],
  ];
  const reportWith = (text: string) =>
    buildReport(
      input({
        version: text,
        connection: { kind: text, local: true, model: text },
        run: run({ steps: [{ n: 3, tool: text, ok: false, error: text }], offeredTools: ['click'] }),
        blockedBy: blocked({ evidence: [{ type: 'failed-call', n: 3, tool: text, text }] }),
        scrub: [],
      }),
    );
  for (const [name, text, needles] of cases) {
    it(`${name}: nothing of it reaches the title, body or link, from any free-text input`, () => {
      const r = reportWith(text);
      const l = buildIssueLink(r);
      for (const n of needles.filter((x) => !/^[[\]!<>@\n]+$/.test(x))) {
        expect(r.title, n).not.toContain(n);
        expect(r.body, n).not.toContain(n);
        expect(new URL(l.url).searchParams.get('report') ?? '', n).not.toContain(n);
        expect(new URL(l.url).searchParams.get('title') ?? '', n).not.toContain(n);
      }
    });
  }
  it('hides the value after a scrub match in another spelling: case, spaces, compatibility forms, a decomposed accent', () => {
    expect(scrubValues('Transfer  money to Lee', ['transfer money to lee'])).toBe('(hidden)');
    expect(scrubValues('cafe\u0301 pw', ['café pw'])).toBe('(hidden)');
    expect(scrubValues('ＴＯＫＥＮ－９９９', ['token-999'])).toBe('(hidden)');
    expect(scrubValues('x correct\u200b horse y', ['correct horse'])).toBe('x (hidden) y');
    expect(scrubValues('percent correct%20horse', ['correct horse'])).toBe('percent (hidden)');
    expect(scrubValues('Abcdef abcdef ABCDEF', ['abcdef'])).toBe('(hidden) (hidden) (hidden)');
    expect(scrubValues('a.b*c', ['a.b*c'])).toBe('(hidden)');
  });
});

describe('error lines (H3)', () => {
  it('reads the code from the start of the message only', () => {
    expect(errorLine(`Click ok then ${'x '.repeat(150)} declined timed out turned off`)).toBeNull();
    expect(errorLine('Error: something about Acme')).toBe('tool-error');
    expect(errorLine('Pointer fine. Later the page said: failed')).toBe('tool-error');
  });
  it('maps Palinurus tool messages to fixed codes', () => {
    const t: Array<[string, string]> = [
      ['Unknown tool "save_file".', 'unknown-tool'],
      ['The user declined running this JavaScript expression. The run was stopped; nothing ran', 'declined'],
      ['Stopped by user while waiting for manual action.', 'stopped'],
      ['Request timed out after 30000ms', 'timeout'],
      ['evaluate_js is turned off (Settings → Tool groups → Dev).', 'not-allowed'],
      ['Not opened: that site is not allowed. Only the allowed sites can be opened.', 'not-allowed'],
      ['view_images needs a model with vision turned on.', 'no-vision'],
      ['No visible elements matched the query.', 'not-found'],
      ['No request with the id r9', 'not-found'],
      ['get_html needs refs: an array of 1–30 element numbers', 'invalid-input'],
      ['x.bin is a binary file (2 KB); cannot read it as text.', 'unreadable'],
      ['Error: net::ERR_CONNECTION_REFUSED', 'network'],
      ['Error: Cannot read properties of undefined (reading foo)', 'tool-error'],
    ];
    for (const [text, code] of t) expect(errorLine(text), text).toBe(code);
    for (const c of ERROR_CODES) expect(errorLine(c)).toBe(c);
  });
  it('looks only at the start of a long message: page text after it does not change the code', () => {
    expect(errorCode(`Click failed. ${'x '.repeat(400)} timed out declined`)).toBe('tool-error');
  });
  it('never shows file names, paths, tab addresses or script exception text', () => {
    for (const text of ['Not read: /Users/someuser/secret.pdf', 'Scripts can be read on http and https pages only; this tab shows chrome://settings/passwords', 'Uncaught ReferenceError: hunter2 is not defined at https://bank.example.com/app.js:10:5', 'ENOENT: no such file C:\\Users\\kim\\tax.xlsx']) {
      const out = errorLine(text) ?? '';
      expect(out, text).not.toMatch(/someuser|secret|chrome:|settings|hunter2|bank|example|app\.js|Users|tax/);
    }
  });
  it('leaves out every message it has no code for, whatever the tool', () => {
    for (const tool of ['click', 'type', 'get_page', 'evaluate_js']) {
      for (const text of ['Dear Mr Kim, hello', 'Pointer is blocked by another layer. Try again later.', 'Blocked by "Accept cookies" overlay', 'Something odd happened with Acme']) {
        expect(errorLine(text), `${tool}: ${text}`).toBeNull();
      }
    }
    expect(errorLine('')).toBeNull();
    expect(errorLine(undefined)).toBeNull();
  });
  it('shows only a code, never a clause of the message', () => {
    for (const text of ['Pointer is blocked by another layer', 'Wrote photo.jpg; token=abc', 'Dear Mr Kim', 'Failed: https://bank.example.com/x timed out']) {
      const out = errorLine(text);
      expect(out === null || (ERROR_CODES as readonly string[]).includes(out), text).toBe(true);
    }
  });
});

describe('cuts never split a code point (H2)', () => {
  it('cut() keeps whole characters at every offset around the limit', () => {
    for (const max of [1, 5, 60, 70, 200]) {
      for (let before = max - 2; before <= max + 1; before++) {
        const s = `${'a'.repeat(Math.max(0, before))}😀${'b'.repeat(10)}`;
        const out = cut(s, max);
        expect(hasLoneSurrogate(out), `${max}/${before}`).toBe(false);
        expect(() => encodeURIComponent(out)).not.toThrow();
        expect(Array.from(out.replace(/…$/, '')).length).toBeLessThanOrEqual(max);
      }
    }
  });
  it('wellFormed() drops a lone surrogate', () => {
    expect(wellFormed('a\uD83Db\uDE00c')).toBe('abc');
    expect(wellFormed('a😀b')).toBe('a😀b');
  });
  it('a report and its link never throw or carry a lone surrogate, for an emoji anywhere in the free inputs', () => {
    const emoji = '😀';
    for (let n = 0; n <= 3; n++) {
      for (const len of [20, 59, 60, 61, 160, 199, 200]) {
        const pad = 'a'.repeat(Math.max(0, len - n));
        const r = buildReport(
          input({
            version: `1.${pad}${emoji}`,
            connection: { kind: 'openai', local: true, model: `${pad}${emoji}` },
            run: run({ steps: [{ n: 1, tool: 'click', ok: false, error: `Pointer is blocked by ${pad}${emoji}` }, { n: 2, tool: 'click', ok: false, error: `${emoji}${pad}` }] }),
            blockedBy: blocked({ where: 1, evidence: [{ type: 'failed-call', n: 2, tool: 'click', text: `${pad}${emoji}` }] }),
          }),
        );
        for (const max of [ISSUE_URL_MAX_CHARS, 1500, 800, 400]) {
          let url = '';
          expect(() => (url = buildIssueLink(r, max).url)).not.toThrow();
          expect(hasLoneSurrogate(decodeURIComponent(url))).toBe(false);
        }
      }
    }
  });
  it('buildIssueLink does not throw for a report whose title or body has a lone surrogate', () => {
    const r = { kind: 'site' as const, title: `[site] ${'a'.repeat(5)}\uD83D`, body: `x\uDE00${'y'.repeat(9000)}` };
    expect(() => buildIssueLink(r)).not.toThrow();
    expect(() => buildIssueLink(r, 300)).not.toThrow();
  });
});

describe('the issue link', () => {
  it('opens a prefilled new issue on the project with a [kind] category title and the body', () => {
    const r = buildReport(input());
    const l = buildIssueLink(r);
    const u = new URL(l.url);
    expect(`${u.origin}${u.pathname}`).toBe(ISSUE_NEW_URL);
    expect(u.searchParams.get('title')).toBe('[missing-tool] save file');
    expect(u.searchParams.get('report')).toBe(r.body);
    expect(u.searchParams.get('template')).toBe('stuck-report.yml');
    expect(u.searchParams.get('kind')).toBe('missing-tool');
    expect(u.searchParams.get('labels')).toBe('stuck-report,stuck:missing-tool');
    expect(l.summarised).toBe(false);
    expect(l.fullText).toBe(r.body);
  });
  it('uses a summary of the facts and a paste request when the link is over the limit', () => {
    const many = Array.from({ length: 80 }, (_, i) => `tool_${i}_abcdefghij`);
    const steps = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, tool: 'click', ok: false, error: 'No element with ref' }));
    const r = buildReport(input({ run: run({ offeredTools: many, steps }), blockedBy: blocked({ where: 30, evidence: steps.slice(0, 6).map((s) => ({ type: 'failed-call' as const, n: s.n, tool: 'click', text: 'not-found' })) }) }));
    expect(buildIssueLink(r, 100_000).summarised).toBe(false);
    const l = buildIssueLink(r, 1500);
    expect(l.url.length).toBeLessThanOrEqual(1500);
    expect(l.summarised).toBe(true);
    const sent = new URL(l.url).searchParams.get('report') ?? '';
    expect(sent).toContain(PASTE_NOTICE);
    expect(sent).toContain('Blocked by: missing-tool');
    expect(sent).toContain('Needed: save file');
    expect(sent).not.toContain('Offered tools');
    expect(l.fullText).toBe(r.body);
    expect(l.fullText).toContain('Offered tools (80)');
  });
  it('a real report stays under the limit on its own', () => {
    expect(buildIssueLink(buildReport(input())).summarised).toBe(false);
    expect(ISSUE_URL_MAX_CHARS).toBeLessThan(8000);
  });
  it('always fits, even for a small limit', () => {
    const r = buildReport(input({ connection: { kind: 'openai', local: true, model: 'm'.repeat(60) }, run: run({ offeredTools: Array.from({ length: 80 }, (_, i) => `tool_${i}_abcdefghij`) }) }));
    expect(buildIssueLink(r, 100_000).url.length).toBeGreaterThan(1200);
    const l = buildIssueLink(r, 1200);
    expect(l.url.length).toBeLessThanOrEqual(1200);
    expect(l.summarised).toBe(true);
  });
});

describe('sanitize helpers', () => {
  it('accepts model labels such as hf.co/user/model:Q4 but not addresses', () => {
    expect(safeLabel('qwen3:30b-a3b')).toBe('qwen3:30b-a3b');
    expect(safeLabel('hf.co/user/model:Q4_K_M')).toBe('hf.co/user/model:Q4_K_M');
    for (const bad of ['https://x.test', '', 'qwen3:14b@192.168.0.7', '192.168.0.7:11434/v1', 'user@corp.com', 'localhost:1234/v1', 'fe80::1', '2001:db8::7334', 'gpu.example.com/v1', 'gpu-box.internal', 'nas.lan:1234', 'mac-studio.local', 'host.corp.example.com', 'bank.com']) expect(safeLabel(bad), bad).toBe('unknown');
    for (const good of ['llama3.1:8b', 'qwen2.5-coder:7b', 'gemma-3-27b', 'huggingface.co/org/model:Q4', 'gpt-4o']) expect(safeLabel(good), good).toBe(good);
  });
});
