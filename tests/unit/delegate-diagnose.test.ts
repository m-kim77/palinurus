import { afterEach, describe, expect, it, vi } from 'vitest';
import { NEEDED_CATEGORIES, blockedByAnswerView, buildDiagnosisQuestion, diagnose, diagRunOf, evidenceOf, parseCategory, parseDiagnosis, shouldDiagnose, type DiagRun } from '../../src/lib/delegate/diagnose';
import { HIDDEN, recordMask } from '../../src/lib/delegate/mask';
import { applyEvent, finishRecord, newRecord } from '../../src/lib/delegate/record';

const run = (over: Partial<DiagRun> = {}): DiagRun => ({
  reason: 'max-steps',
  outcome: 'partial',
  offeredTools: ['get_page', 'click', 'screenshot'],
  steps: [
    { n: 1, tool: 'get_page', ok: true },
    { n: 2, tool: 'click', ok: false, error: 'No element with ref 9', args: { ref: 9 } },
  ],
  ...over,
});
const answer = (o: unknown) => JSON.stringify(o);

afterEach(() => vi.restoreAllMocks());

describe('shouldDiagnose', () => {
  it('asks about runs that ended without a verified result', () => {
    for (const reason of ['max-steps', 'repeating', 'error'] as const) expect(shouldDiagnose({ reason })).toBe(true);
    for (const outcome of ['partial', 'failed'] as const) expect(shouldDiagnose({ reason: 'answer', outcome })).toBe(true);
    expect(shouldDiagnose({ reason: 'max-steps', outcome: 'unverified' })).toBe(true);
    expect(shouldDiagnose({ reason: 'timeout', timeoutScope: 'execution' })).toBe(true);
    expect(shouldDiagnose({ reason: 'timeout' })).toBe(true);
  });
  it('asks about an unverified answer only when a planned step or the last call failed', () => {
    expect(shouldDiagnose({ reason: 'answer', outcome: 'unverified' })).toBe(false);
    expect(shouldDiagnose({ reason: 'answer', outcome: 'unverified', steps: [{ ok: true }] })).toBe(false);
    expect(shouldDiagnose({ reason: 'answer', outcome: 'unverified', steps: [{ ok: true }, { ok: false }] })).toBe(true);
    expect(shouldDiagnose({ reason: 'answer', outcome: 'unverified', planFailed: true })).toBe(true);
  });
  it('does not ask about a stopped or declined run, or a complete one', () => {
    expect(shouldDiagnose({ reason: 'aborted', outcome: 'partial' })).toBe(false);
    expect(shouldDiagnose({ reason: 'declined', outcome: 'failed' })).toBe(false);
    expect(shouldDiagnose({ reason: 'answer', outcome: 'complete' })).toBe(false);
    expect(shouldDiagnose({})).toBe(false);
  });
  it('does not ask about a wait for a person: needs-user, or a timeout of an unanswered question', () => {
    expect(shouldDiagnose({ reason: 'needs-user', outcome: 'partial' })).toBe(false);
    expect(shouldDiagnose({ reason: 'timeout', outcome: 'partial', timeoutScope: 'user' })).toBe(false);
    expect(shouldDiagnose({ reason: 'timeout', outcome: 'partial', timeoutScope: 'approval' })).toBe(false);
    expect(shouldDiagnose({ reason: 'timeout', outcome: 'partial', timeoutScope: 'execution' })).toBe(true);
  });
  it('asks about a chat answer (no outcome) only when something shows it did not finish', () => {
    expect(shouldDiagnose({ reason: 'answer' })).toBe(false);
    expect(shouldDiagnose({ reason: 'answer', steps: [{ ok: true }, { ok: true }] })).toBe(false);
    expect(shouldDiagnose({ reason: 'answer', steps: [{ ok: true }, { ok: false }] })).toBe(true);
    expect(shouldDiagnose({ reason: 'answer', planFailed: true, steps: [{ ok: true }] })).toBe(true);
  });
});

describe('diagnose', () => {
  it('asks the model once and gives no tools or retries', async () => {
    const ask = vi.fn(async () => ({ text: 'not json', usage: { ms: 50, promptTokens: 10, outputTokens: 3 } }));
    const d = await diagnose(run(), ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(d?.usage).toEqual({ modelCalls: 1, modelMs: 50, promptTokens: 10, outputTokens: 3 });
  });
  it('keeps the model\'s step number only when the record has that step', async () => {
    const ask = (where: number) => async () => ({ text: answer({ kind: 'tool-misuse', where }) });
    expect((await diagnose(run(), ask(2)))?.blockedBy.where).toBe(2);
    expect((await diagnose(run(), ask(99)))?.blockedBy.where).toBeNull();
  });
  it('does not ask for stopped, declined, complete or waiting runs', async () => {
    const ask = vi.fn(async () => ({ text: '{}' }));
    expect(await diagnose(run({ reason: 'aborted' }), ask)).toBeNull();
    expect(await diagnose(run({ reason: 'declined' }), ask)).toBeNull();
    expect(await diagnose(run({ reason: 'needs-user' }), ask)).toBeNull();
    expect(await diagnose(run({ reason: 'timeout', timeoutScope: 'user' }), ask)).toBeNull();
    expect(await diagnose(run({ reason: 'answer', outcome: 'complete' }), ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
  });
  it('keeps a well-formed answer as closed values, the model\'s words apart, and the record\'s evidence beside it', async () => {
    const d = await diagnose(run(), async () => ({ text: answer({ kind: 'missing-tool', needed: 'save-file', needed_text: 'save a screenshot to a file', where: 2, note: 'No way to attach.' }) }));
    expect(d?.blockedBy).toMatchObject({ kind: 'missing-tool', needed: 'save-file', where: 2 });
    expect(d?.blockedBy.evidence).toContainEqual({ type: 'failed-call', n: 2, tool: 'click', text: 'not-found' });
    expect(d?.local).toEqual({ neededText: 'save a screenshot to a file', note: 'No way to attach.', unofferedTools: [] });
    const stored = JSON.stringify(d?.blockedBy);
    expect(stored).not.toContain('screenshot to a file');
    expect(stored).not.toContain('No way to attach');
  });
  it('accepts the answer inside one code fence', async () => {
    const d = await diagnose(run(), async () => ({ text: `\`\`\`json\n${answer({ kind: 'site', note: 'login page' })}\n\`\`\`` }));
    expect(d?.blockedBy.kind).toBe('site');
  });
  it('turns a malformed answer into unknown with the record as evidence', async () => {
    for (const text of ['I am stuck', answer({ kind: 'lazy' }), answer({ kind: 'site', where: 'two' }), answer({ kind: 'site', where: -1 }), answer({ kind: 'model', note: 5 }), answer({ kind: 'missing-tool', needed_text: {} }), `Sure! ${answer({ kind: 'site' })}`, '[]', '{"kind": "site"', '']) {
      const d = await diagnose(run(), async () => ({ text }));
      expect(d?.blockedBy, text).toMatchObject({ kind: 'unknown', needed: null, where: null });
      expect(d?.blockedBy.evidence.length).toBeGreaterThan(0);
      expect(d?.local).toEqual({ neededText: '', note: '', unofferedTools: [] });
    }
  });
  it('treats a failed question as unknown, costs no call, does not ask again, and logs only the error kind', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ask = vi.fn(async () => {
      throw new TypeError('fetch failed: http://192.168.0.7:1234/v1 for page "Dear Mr. Kim"');
    });
    const d = await diagnose(run(), ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(d?.blockedBy.kind).toBe('unknown');
    expect(d?.usage.modelCalls).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('TypeError');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/192\.168|Kim|fetch failed/);
  });
  it('hides credentials the model repeats in its local notes', async () => {
    const d = await diagnose(run(), async () => ({ text: answer({ kind: 'model', note: 'api_key=sk-abcdef123456 was rejected by https://u:pw@host.test/x?token=abc' }) }));
    expect(d?.local.note).not.toContain('sk-abcdef123456');
    expect(d?.local.note).not.toContain('pw@');
  });
});

describe('the raw name of an unoffered tool stays local', () => {
  const steps = [{ n: 1, tool: 'save_file', ok: false, error: 'Unknown tool "save_file".' }, { n: 2, tool: 'save_file', ok: false, error: 'Unknown tool' }, { n: 3, tool: 'click', ok: true }];
  it('is in the local notes, once, also when the answer is malformed or the question fails', async () => {
    const ok = await diagnose(run({ steps }), async () => ({ text: answer({ kind: 'missing-tool', needed: 'save-file' }) }));
    expect(ok?.local.unofferedTools).toEqual(['save_file']);
    const bad = await diagnose(run({ steps }), async () => ({ text: 'nope' }));
    expect(bad?.local.unofferedTools).toEqual(['save_file']);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failed = await diagnose(run({ steps }), async () => {
      throw new Error('x');
    });
    expect(failed?.local.unofferedTools).toEqual(['save_file']);
  });
  it('is masked and cut, and is not in blocked_by, its evidence or the answer view', async () => {
    const odd = [{ n: 1, tool: `sk-live-ABCDEF1234567890 ${'z'.repeat(100)}`, ok: true }];
    const d = await diagnose(run({ steps: odd, reason: 'error' }), async () => ({ text: answer({ kind: 'model' }) }));
    expect(d?.local.unofferedTools[0]).not.toContain('sk-live-ABCDEF1234567890');
    expect(d?.local.unofferedTools[0].length).toBeLessThanOrEqual(65);
    const e = await diagnose(run({ steps }), async () => ({ text: answer({ kind: 'missing-tool', needed: 'save-file' }) }));
    expect(JSON.stringify([e?.blockedBy, blockedByAnswerView(e!.blockedBy)])).not.toContain('save_file');
  });
});

describe('parseDiagnosis (needed is a category)', () => {
  it('has a closed list of categories', () => {
    expect([...NEEDED_CATEGORIES]).toEqual(['save-file', 'download', 'upload', 'file-picker', 'iframe', 'canvas', 'new-window', 'popup', 'clipboard', 'drag-and-drop', 'keyboard-shortcut', 'permission-prompt', 'login', 'captcha', 'other']);
  });
  it('reads a category however it is spelled, and anything else as other', () => {
    expect(parseCategory('Save file')).toBe('save-file');
    expect(parseCategory('drag_and_drop')).toBe('drag-and-drop');
    expect(parseCategory(' CAPTCHA ')).toBe('captcha');
    for (const v of ['save a screenshot to a file', 'https://bank.example.com', '', 5, null, undefined, {}, ['save-file']]) expect(parseCategory(v)).toBe('other');
  });
  it('keeps needed only for missing-tool', () => {
    expect(parseDiagnosis(answer({ kind: 'missing-tool', needed: 'upload' }))?.blocked).toEqual({ kind: 'missing-tool', needed: 'upload', where: null });
    expect(parseDiagnosis(answer({ kind: 'missing-tool' }))?.blocked.needed).toBe('other');
    expect(parseDiagnosis(answer({ kind: 'missing-tool', needed: 'bank wire page' }))?.blocked.needed).toBe('other');
    for (const kind of ['tool-misuse', 'site', 'needs-user', 'model', 'unknown']) {
      const p = parseDiagnosis(answer({ kind, needed: 'upload', needed_text: 'attach a file', note: 'n' }));
      expect(p?.blocked.needed, kind).toBeNull();
      expect(p?.local.neededText, kind).toBe('');
    }
  });
  it('keeps an older-style free wording in needed as local text, not as the category', () => {
    const p = parseDiagnosis(answer({ kind: 'missing-tool', needed: 'save a screenshot to a file' }));
    expect(p?.blocked.needed).toBe('other');
    expect(p?.local.neededText).toBe('save a screenshot to a file');
  });
  it('defaults the optional fields and cuts local text to one line', () => {
    expect(parseDiagnosis(answer({ kind: 'unknown' }))).toEqual({ blocked: { kind: 'unknown', needed: null, where: null }, local: { neededText: '', note: '' } });
    expect(parseDiagnosis(answer({ kind: 'site', where: 0 }))?.blocked.where).toBeNull();
    const p = parseDiagnosis(answer({ kind: 'missing-tool', needed_text: `a\n${'x'.repeat(500)}`, note: 'n'.repeat(900) }));
    expect(p?.local.neededText.includes('\n')).toBe(false);
    expect(p?.local.neededText.length).toBeLessThanOrEqual(201);
    expect(p?.local.note.length).toBeLessThanOrEqual(401);
  });
  it('does not split an emoji when it cuts the local text', () => {
    const p = parseDiagnosis(answer({ kind: 'site', note: `${'a'.repeat(399)}😀tail` }));
    expect(() => encodeURIComponent(p?.local.note ?? '')).not.toThrow();
  });
});

describe('evidence from the record', () => {
  it('attaches calls of tools that were not offered, without their names', () => {
    const e = evidenceOf(run({ steps: [{ n: 1, tool: 'bash', ok: false, error: 'Unknown tool bash' }, { n: 2, tool: 'click', ok: true }] }));
    expect(e).toContainEqual({ type: 'unoffered-tool', n: 1, tool: '(unoffered tool)' });
    expect(e).toContainEqual({ type: 'failed-call', n: 1, tool: '(unoffered tool)', text: 'unknown-tool' });
    expect(JSON.stringify(e)).not.toContain('bash');
  });
  it('does not call an offered tool unoffered', () => {
    expect(evidenceOf(run({ steps: [{ n: 1, tool: 'click', ok: true }] })).some((e) => e.type === 'unoffered-tool')).toBe(false);
  });
  it('notes the same call repeated three or more times in a row', () => {
    const same = (n: number) => ({ n, tool: 'click', ok: true, args: { ref: 3 } });
    expect(evidenceOf(run({ steps: [same(1), same(2), same(3), same(4)] }))).toContainEqual({ type: 'repeated', n: 1, tool: 'click', count: 4 });
    expect(evidenceOf(run({ steps: [same(1), same(2)] })).some((e) => e.type === 'repeated')).toBe(false);
    const other = { n: 3, tool: 'click', ok: true, args: { ref: 4 } };
    expect(evidenceOf(run({ steps: [same(1), same(2), other] })).some((e) => e.type === 'repeated')).toBe(false);
  });
  it('does not call calls with hidden or cut values repeats: their real values may differ', () => {
    const typed = (n: number) => ({ n, tool: 'click', ok: true, args: { ref: 3, text: HIDDEN } });
    expect(evidenceOf(run({ steps: [typed(1), typed(2), typed(3), typed(4)] })).some((e) => e.type === 'repeated')).toBe(false);
    const cutArg = (n: number) => ({ n, tool: 'click', ok: true, args: { label: `${'a'.repeat(300)}…` } });
    expect(evidenceOf(run({ steps: [cutArg(1), cutArg(2), cutArg(3)] })).some((e) => e.type === 'repeated')).toBe(false);
    const nested = (n: number) => ({ n, tool: 'click', ok: true, args: { steps: [{ value: HIDDEN }] } });
    expect(evidenceOf(run({ steps: [nested(1), nested(2), nested(3)] })).some((e) => e.type === 'repeated')).toBe(false);
  });
  it('keeps the failed call at the step the model named, and limits the count', () => {
    const steps = Array.from({ length: 20 }, (_, i) => ({ n: i + 1, tool: 'click', ok: false, error: 'No element with ref', args: { ref: i } }));
    const e = evidenceOf(run({ steps }), 2);
    expect(e.filter((x) => x.type === 'failed-call').length).toBeLessThanOrEqual(6);
    expect(e.some((x) => x.type === 'failed-call' && x.n === 2)).toBe(true);
    expect(e.some((x) => x.type === 'failed-call' && x.n === 20)).toBe(true);
  });
  it('gives an error as a fixed code, and leaves out one it cannot make safe', () => {
    const e = evidenceOf(run({ steps: [{ n: 1, tool: 'click', ok: false, error: 'Request timed out after 30000ms' }, { n: 2, tool: 'type', ok: false, error: 'Dear Mr Kim your balance' }] }));
    expect(e).toContainEqual({ type: 'failed-call', n: 1, tool: 'click', text: 'timeout' });
    expect(e.some((x) => x.type === 'failed-call' && x.n === 2 && x.text === null)).toBe(true);
  });
  it('lists the model\'s claim and the record separately when they disagree', async () => {
    const d = await diagnose(run({ steps: [{ n: 1, tool: 'click', ok: true }], reason: 'error' }), async () => ({ text: answer({ kind: 'missing-tool', needed: 'upload' }) }));
    expect(d?.blockedBy.kind).toBe('missing-tool');
    expect(d?.blockedBy.evidence).toEqual([]);
  });
});

describe('the question', () => {
  it('lists the offered tools, the latest calls with their errors and the categories, and asks for the fixed fields', () => {
    const q = buildDiagnosisQuestion(run());
    expect(q).toContain('get_page, click, screenshot');
    expect(q).toContain('2. click → FAILED: No element with ref 9');
    for (const k of ['missing-tool', 'tool-misuse', 'site', 'needs-user', 'model', 'unknown', 'needed', 'needed_text', 'where', 'note', ...NEEDED_CATEGORIES]) expect(q).toContain(k);
    expect(q).toMatch(/do not call any tool/i);
  });
  it('masks the errors it quotes, and names only offered tools', () => {
    const q = buildDiagnosisQuestion(run({ steps: [{ n: 1, tool: 'click', ok: false, error: 'failed at https://u:pw@site.test/?token=abc123abc123 password=hunter2hunter2' }, { n: 2, tool: 'sk-secret-tool', ok: true }] }));
    expect(q).not.toContain('hunter2hunter2');
    expect(q).not.toContain('u:pw@');
    expect(q).not.toContain('sk-secret-tool');
  });
});

describe('from a delegate record', () => {
  const mask = recordMask(() => []);
  const start = () => newRecord({ run: 'd1', requester: { session: 's', client: 'C' }, model: { connection: 'p', label: 'L', kind: 'ollama', model: 'm' }, task: 't', offeredTools: ['click'], now: 0 }, mask);
  it('describes the record, with tools added later counted as offered', () => {
    let r = start();
    const call = { id: 'c1', name: 'upload_file', arguments: { ref: 1 } };
    r = applyEvent(r, { type: 'tools-changed', added: ['upload_file'], removed: [] }, mask, 1);
    r = applyEvent(r, { type: 'tool-start', call }, mask, 2);
    r = applyEvent(r, { type: 'tool-end', call, output: { text: 'nope', error: true, ms: 1 } }, mask, 3);
    r = finishRecord(r, { reason: 'max-steps' }, mask, 4);
    const d = diagRunOf(r);
    expect(d.offeredTools).toEqual(['click', 'upload_file']);
    expect(d.steps).toMatchObject([{ n: 1, tool: 'upload_file', ok: false, error: 'nope' }]);
    expect(shouldDiagnose(d)).toBe(true);
    expect(evidenceOf(d).some((e) => e.type === 'unoffered-tool')).toBe(false);
  });
  it('carries the timeout scope, so a wait for a person is not diagnosed', () => {
    const r = finishRecord(start(), { reason: 'timeout', timeoutScope: 'user' }, mask, 4);
    expect(diagRunOf(r).timeoutScope).toBe('user');
    expect(shouldDiagnose(diagRunOf(r))).toBe(false);
    expect(shouldDiagnose(diagRunOf(finishRecord(start(), { reason: 'timeout', timeoutScope: 'execution' }, mask, 4)))).toBe(true);
  });
});

describe('answer detail (§4.8)', () => {
  it('carries only the kind and the category', () => {
    const view = blockedByAnswerView({ kind: 'missing-tool', needed: 'upload', where: 3, evidence: [{ type: 'failed-call', n: 1, tool: 'click', text: 'timeout' }] });
    expect(view).toEqual({ kind: 'missing-tool', needed: 'upload' });
  });
  it('has no free text to carry: a model\'s wording never reaches the stored blocked_by', async () => {
    const d = await diagnose(run(), async () => ({ text: answer({ kind: 'missing-tool', needed: 'https://bank.example.com/pay', needed_text: 'Dear Mr. Kim, 1,234 won', note: 'secret page text' }) }));
    const all = JSON.stringify([d?.blockedBy, blockedByAnswerView(d!.blockedBy)]);
    for (const n of ['bank.example.com', 'Kim', 'secret page text', '1,234']) expect(all).not.toContain(n);
  });
});
