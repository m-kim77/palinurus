import { describe, expect, it } from 'vitest';
import { PRESETS, readSourceSearchArgs, searchSources, secretSpans, shorten, sourceSearchText, maskSourceText, type Source } from '../../src/lib/recon/sources';
import { formatAround, sourceStretch } from '../../src/lib/recon/source-format';

const ok = (a: Record<string, unknown>) => {
  const r = readSourceSearchArgs(a);
  if ('error' in r) throw new Error(r.error);
  return r;
};
const src = (id: string, text: string, url = `https://shop.test/${id}.js`): Source => ({ id, url, text });
const matchesOf = (preset: keyof typeof PRESETS, text: string) => searchSources([src('s1', text)], ok({ preset }), { raw: true }).scripts[0]?.matches.map((m) => m.match) ?? [];

describe('presets', () => {
  it('endpoints: API paths and fetch / XHR / WebSocket addresses, not plain words or CSS', () => {
    const code = `fetch("/api/v2/orders?id="+id);x.open("POST","/internal/admin/users");new WebSocket("wss://rt.shop.test/live");axios.get('/graphql');var u="https://api.shop.test/v1/me";`;
    const found = matchesOf('endpoints', code).join(' | ');
    expect(found).toContain('/api/v2/orders');
    expect(found).toContain('/internal/admin/users');
    expect(found).toContain('wss://rt.shop.test/live');
    expect(found).toContain('/graphql');
    expect(found).toContain('https://api.shop.test/v1/me');
    expect(matchesOf('endpoints', 'var a = "hello world"; color: "red"; x = 1/2;')).toEqual([]);
  });

  it('secrets: key-shaped strings and credential-named assignments, not ordinary assignments', () => {
    const code = `const cfg={apiKey:"AIzaSyA1234567890abcdefghijklmnopqrstu",name:"shop"};var aws="AKIAABCDEFGHIJKLMNOP";client_secret = 'p4ssw0rd-long-one';`;
    const found = searchSources([src('s1', code)], ok({ preset: 'secrets' }), { raw: true }).scripts[0].matches;
    expect(found.map((m) => m.kind)).toEqual(expect.arrayContaining(['Google API key', 'AWS access key id', 'credential-named value']));
    expect(found.some((m) => m.match.includes('shop'))).toBe(false);
    expect(matchesOf('secrets', 'var token = t; const name = "keyboard"; tokenize(x);')).toEqual([]);
  });

  it('sinks: innerHTML, document.write, eval, message listeners and location assignments, not comparisons', () => {
    const code = `el.innerHTML = q; document.write(x); eval(s); window.addEventListener("message", h); location.href = next; if (location.href == a) {}; el.textContent = q;`;
    const found = matchesOf('sinks', code).join(' | ');
    for (const s of ['innerHTML =', 'document.write(', 'eval(', 'addEventListener("message"', 'location.href =']) expect(found).toContain(s);
    expect(found).not.toContain('==');
    expect(found).not.toContain('textContent');
  });

  it('comments: TODO / FIXME and debug flags', () => {
    const found = matchesOf('comments', '// TODO: remove admin bypass\nvar debug = true; /* FIXME auth */ var todos = [];').join(' | ');
    expect(found).toContain('TODO: remove admin bypass');
    expect(found).toContain('debug = true');
    expect(found).toContain('FIXME auth');
    expect(found).not.toContain('todos');
  });

  it('sourcemaps: sourceMappingURL lines', () => {
    expect(matchesOf('sourcemaps', 'x();\n//# sourceMappingURL=app.js.map')).toEqual(['//# sourceMappingURL=app.js.map']);
    expect(matchesOf('sourcemaps', 'var map = new Map();')).toEqual([]);
  });
});

describe('hidden values in sources', () => {
  it('finds the spans of secrets and shortens them to the first 4 and last 2 characters', () => {
    const code = 'var k = "AKIAABCDEFGHIJKLMNOP"; var password = "hunter2hunter2";';
    const spans = secretSpans(code);
    expect(spans.map((s) => code.slice(s.start, s.end))).toEqual(['AKIAABCDEFGHIJKLMNOP', 'hunter2hunter2']);
    expect(shorten('AKIAABCDEFGHIJKLMNOP')).toBe('AKIA…OP');
  });

  it('shows secrets preset matches shortened, and in full for a site the user opened up', () => {
    const code = 'var k = "AKIAABCDEFGHIJKLMNOP";';
    const masked = searchSources([src('s1', code)], ok({ preset: 'secrets' }), { raw: false }).scripts[0].matches[0];
    expect(masked.match).toBe('AKIA…OP');
    expect(masked.context).not.toContain('AKIAABCDEFGHIJKLMNOP');
    const raw = searchSources([src('s1', code)], ok({ preset: 'secrets' }), { raw: true }).scripts[0].matches[0];
    expect(raw.match).toBe('AKIAABCDEFGHIJKLMNOP');
  });

  it('hides secrets in the context of other matches and leaves out matches inside a hidden value', () => {
    const code = 'var apiKey = "sk-abcdefghijklmnopqrstuv"; fetch("/api/me");';
    const r = searchSources([src('s1', code)], ok({ query: 'fetch', context: 80 }), { raw: false });
    expect(r.scripts[0].matches[0].context).not.toContain('sk-abcdefghijklmnopqrstuv');
    const probe = searchSources([src('s1', code)], ok({ query: 'sk-abc' }), { raw: false });
    expect(probe.scripts).toEqual([]);
  });

  it('gives no sign at all that a query matched inside a hidden value, so a secret cannot be guessed a character at a time', () => {
    const code = 'var apiKey = "sk-abcdefghijklmnopqrstuv"; fetch("/api/me");';
    const probe = searchSources([src('s1', code)], ok({ query: 'sk-abc' }), { raw: false });
    expect(sourceSearchText(probe, { unavailable: [], skipped: 0, scripts: 1 })).not.toMatch(/hidden|fell inside/i);
    expect(sourceSearchText(probe, { unavailable: [], skipped: 0, scripts: 1 })).toBe(sourceSearchText(searchSources([src('s1', code)], ok({ query: 'sk-zzz' }), { raw: false }), { unavailable: [], skipped: 0, scripts: 1 }));
  });

  it('runs the query on text whose hidden values are blanked out, so a lookaround cannot test them', () => {
    const code = 'var apiKey = "sk-abcdefghijklmnopqrstuv"; go();';
    expect(searchSources([src('s1', code)], ok({ query: '(?<=sk-abcdefghijklmnopqrstuv)"', regex: true }), { raw: false }).scripts).toEqual([]);
    expect(searchSources([src('s1', code)], ok({ query: '"(?=sk-abc)', regex: true }), { raw: false }).scripts).toEqual([]);
    expect(searchSources([src('s1', code)], ok({ query: '(?<=sk-abcdefghijklmnopqrstuv)"', regex: true }), { raw: true }).scripts).toHaveLength(1);
  });

  it('does not let a query narrow the secrets preset by what a hidden value holds', () => {
    const code = 'var k = "AKIAABCDEFGHIJKLMNOP";';
    expect(searchSources([src('s1', code)], ok({ preset: 'secrets', query: 'AKIAAB' }), { raw: false }).scripts).toEqual([]);
  });

  it('shows a script as it is only when that script is on a site the user opened up', () => {
    const code = 'var apiKey = "sk-abcdefghijklmnopqrstuv"; fetch("/api/me");';
    const r = searchSources([{ ...src('s1', code), raw: true }, src('s2', code, 'https://cdn.other.test/s2.js')], ok({ query: 'fetch', context: 80 }), { raw: false });
    expect(r.scripts[0].matches[0].context).toContain('sk-abcdefghijklmnopqrstuv');
    expect(r.scripts[1].matches[0].context).not.toContain('sk-abcdefghijklmnopqrstuv');
  });
});

describe('secret detection on large scripts', () => {
  it('stays linear on a long run of word characters such as an inlined base64 blob', () => {
    const blob = 'A-b_9'.repeat(40_000);
    const started = performance.now();
    expect(secretSpans(`var data = ${blob}; var token = "abcdef123456";`).map((s) => s.kind)).toEqual(['credential-named value']);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('source search', () => {
  it('groups matches by script with line, column, context, a count and whether more exist', () => {
    const many = Array.from({ length: 5 }, (_, i) => `line ${i} fetch("/api/${i}")`).join('\n');
    const r = searchSources([src('s1', many), src('s2', 'nothing here'), src('s3', 'fetch("/api/x")')], ok({ query: 'fetch', max_matches: 3, context: 10 }), { raw: true });
    expect(r.scripts.map((s) => [s.id, s.total, s.matches.length])).toEqual([
      ['s1', 5, 3],
      ['s3', 1, 0],
    ]);
    expect(r.scripts[0].matches[1]).toMatchObject({ line: 2, column: 8, match: 'fetch' });
    expect(r.scripts[0].matches[1].context).toMatch(/^line 1 fetch\("\/api\//);
    expect(r.more).toBe(true);
  });

  it('applies url_filter and leaves inline scripts out on request', () => {
    const sources = [src('s1', 'fetch(1)', 'https://shop.test/app.js'), { ...src('s2', 'fetch(2)', 'https://shop.test/#inline-1'), inline: true }];
    expect(searchSources(sources, ok({ query: 'fetch', url_filter: 'app.js' }), { raw: true }).scripts.map((s) => s.id)).toEqual(['s1']);
    expect(searchSources(sources, ok({ query: 'fetch', include_inline: false }), { raw: true }).scripts.map((s) => s.id)).toEqual(['s1']);
  });

  it('reads and clamps its arguments, and needs a query or a preset', () => {
    expect(readSourceSearchArgs({ query: 'x' })).toMatchObject({ query: 'x', regex: false, context: 80, maxMatches: 30, includeInline: true });
    expect(readSourceSearchArgs({ query: 'x', context: 9999, max_matches: 9999 })).toMatchObject({ context: 300, maxMatches: 200 });
    expect(readSourceSearchArgs({})).toMatchObject({ error: expect.stringMatching(/query or a preset/) });
    expect(readSourceSearchArgs({ preset: 'nope' })).toMatchObject({ error: expect.stringMatching(/endpoints, secrets, sinks, comments, sourcemaps/) });
    expect(readSourceSearchArgs({ query: '(', regex: true })).toMatchObject({ error: expect.any(String) });
  });

  it('writes the result per script, with what could not be read and the size cap', () => {
    const r = searchSources([src('s1', 'fetch(1)')], ok({ query: 'fetch' }), { raw: true });
    const text = sourceSearchText(r, { unavailable: ['https://cdn.test/x.js (its text was not available)'], cappedAt: 20_000_000, skipped: 3, scripts: 4 });
    expect(text).toMatch(/\[s1\] https:\/\/shop\.test\/s1\.js · 1 match/);
    expect(text).toMatch(/1:1 .*fetch\(1\)/);
    expect(text).toMatch(/cdn\.test\/x\.js \(its text was not available\)/);
    expect(text).toMatch(/20 MB.*3 scripts were not searched/);
    expect(text).toMatch(/nothing was fetched/i);
  });
});

describe('source formatting', () => {
  it('breaks minified code on ; { } around a position, with indentation, and marks the line', () => {
    const code = 'function a(){var x=1;if(x){b("a;b{c}")}return x}function z(){return 2}';
    const at = code.indexOf('return x');
    const out = formatAround(code, at, 2000);
    expect(out.lines.some((l) => /^\s+var x=1;$/.test(l))).toBe(true);
    expect(out.lines.some((l) => l.includes('b("a;b{c}")'))).toBe(true);
    expect(out.lines[out.target]).toContain('return x');
  });

  it('returns plain lines around a line of ordinary code, numbered, with the asked line marked', () => {
    const code = Array.from({ length: 50 }, (_, i) => `line ${i + 1};`).join('\n');
    const text = sourceStretch(code, { line: 25, column: 1, before: 2, after: 2 });
    expect(text.split('\n')).toEqual(['  23 | line 23;', '  24 | line 24;', '> 25 | line 25;', '  26 | line 26;', '  27 | line 27;']);
  });

  it('pretty-prints a long minified line around the column asked for', () => {
    const code = 'var q=0;'.repeat(400) + 'el.innerHTML=userInput;' + 'var r=1;'.repeat(400);
    const text = sourceStretch(code, { line: 1, column: code.indexOf('el.innerHTML') + 1, before: 3, after: 3 });
    expect(text).toMatch(/pretty-printed/);
    expect(text).toMatch(/> .*el\.innerHTML=userInput;/);
    expect(text.split('\n').length).toBeLessThan(12);
  });

  it('says when the line is past the end', () => {
    expect(sourceStretch('a\nb', { line: 9, column: 1, before: 1, after: 1 })).toMatch(/has only 2 lines/);
  });
});

describe('masked source text', () => {
  it('shortens every secret in a stretch of code and leaves the rest', async () => {
    const { maskSourceText } = await import('../../src/lib/recon/sources');
    const code = 'var apiKey = "sk-abcdefghijklmnopqrstuv"; go();';
    const masked = maskSourceText(code);
    expect(masked).toBe(`var apiKey = "sk-a${'•'.repeat(19)}uv"; go();`);
    expect(masked.length).toBe(code.length);
  });

  it('masks the whole script before cutting out the stretch, so a value cut at the edge of the window is still hidden', async () => {
    const { sourceExcerpt } = await import('../../src/lib/recon/source-format');
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlLXNlY3JldC12YWx1ZQ';
    // One minified line: the window around the far end starts inside the token.
    const code = `var t="${jwt}";` + 'a=1;'.repeat(1_200) + 'end();';
    const at = { line: 1, column: code.length - 3, before: 0, after: 0 };
    for (let cut = 0; cut < 40; cut += 7) {
      const shifted = 'x'.repeat(cut) + code;
      const out = sourceExcerpt(shifted, { ...at, column: shifted.length - 3 }, false);
      expect(out).not.toMatch(/c2lnbmF0dXJl|eyJzdWIi/);
    }
    expect(sourceExcerpt(code, { line: 1, column: 10, before: 0, after: 0 }, true)).toContain(jwt.slice(0, 30));
  });
});

describe('inline scripts of a document', () => {
  it('are the <script> elements without src, with the line they start on', async () => {
    const { inlineScripts } = await import('../../src/lib/recon/sources');
    const html = '<html>\n<head><script src="/app.js"></script>\n<script>\nvar a = 1;\n</script></head>\n<body><SCRIPT type="module">go()</SCRIPT><script></script></body></html>';
    expect(inlineScripts(html)).toEqual([
      { text: '\nvar a = 1;\n', line: 3 },
      { text: 'go()', line: 6 },
    ]);
  });
});

describe('secrets in scripts go through the one masking path', () => {
  const CANARY = 'cnryV2bN4mQ6wE8r';

  it('hides a secret written in escaped JSON inside a string', () => {
    const code = `const cfg = "{\\"apiKey\\":\\"${CANARY}\\"}"; init(cfg);`;
    const r = searchSources([src('s1', code)], ok({ query: 'init', context: 80 }), { raw: false });
    expect(JSON.stringify(r)).not.toContain(CANARY.slice(0, 7));
    expect(maskSourceText(code)).not.toContain(CANARY.slice(0, 7));
  });

  it('hides a short token whole: no first or last characters of an 8-character value', () => {
    const code = `const token = "ab12cd34"; send(token);`;
    const r = searchSources([src('s1', code)], ok({ preset: 'secrets' }), { raw: false });
    expect(JSON.stringify(r)).not.toContain('ab12');
    expect(maskSourceText(code)).not.toContain('ab12');
  });

  it('hides credentials that only the general masker knows, in a match\'s context', () => {
    const code = `fetch("https://api.shop.test/v1?access_token=${CANARY}"); go();`;
    const r = searchSources([src('s1', code)], ok({ query: 'go()', context: 120 }), { raw: false });
    expect(JSON.stringify(r)).not.toContain(CANARY.slice(0, 7));
  });
});
