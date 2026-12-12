import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (globalThis as Record<string, unknown>).chrome = { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } }, tabs: { onCreated: { addListener: () => {} } } };
});
import { applyChanges, describeChanges, readResendChanges, setJsonPath, type RequestShape } from '../../src/lib/recon/changes';

const orig: RequestShape = {
  method: 'POST',
  url: 'https://shop.test/api/users/1?view=full&token=abc',
  headers: { Cookie: 'session=s3cr3t', 'Content-Type': 'application/json', 'X-Trace': 't1' },
  body: '{"user":{"id":1,"role":"member"},"note":"hi"}',
};

const read = (args: Record<string, unknown>) => {
  const r = readResendChanges(args);
  if (!r.ok) throw new Error(r.error);
  return r.changes;
};

describe('readResendChanges', () => {
  it('reads every kind of change', () => {
    const c = read({ method: 'put', url: 'https://shop.test/x', set_headers: { 'X-A': '1' }, remove_headers: ['X-Trace'], body: 'b', set_query: { a: '1', b: null }, set_json: { 'user.id': 2 } });
    expect(c).toEqual({ method: 'PUT', url: 'https://shop.test/x', setHeaders: { 'X-A': '1' }, removeHeaders: ['X-Trace'], body: 'b', setQuery: { a: '1', b: null }, setJson: { 'user.id': 2 } });
  });

  it('refuses wrong shapes with a reason the model can act on', () => {
    expect(readResendChanges({ set_headers: ['X-A: 1'] })).toEqual({ ok: false, error: expect.stringMatching(/set_headers/) });
    expect(readResendChanges({ set_headers: { 'X-A': 5 } })).toEqual({ ok: false, error: expect.stringMatching(/string/) });
    expect(readResendChanges({ remove_headers: 'Cookie' })).toEqual({ ok: false, error: expect.stringMatching(/remove_headers/) });
    expect(readResendChanges({ set_query: { a: 1 } })).toEqual({ ok: false, error: expect.stringMatching(/set_query/) });
    expect(readResendChanges({ set_headers: { 'Bad Name': 'x' } })).toEqual({ ok: false, error: expect.stringMatching(/header name/) });
    expect(readResendChanges({ set_headers: { 'X-A': 'a\r\nInjected: 1' } })).toEqual({ ok: false, error: expect.stringMatching(/line break/) });
  });
});

describe('setJsonPath', () => {
  it('sets nested and array paths on a copy', () => {
    const before = { user: { id: 1 }, items: [{ id: 5 }] };
    const after = setJsonPath(before, 'items.0.id', 6);
    expect(after).toEqual({ user: { id: 1 }, items: [{ id: 6 }] });
    expect(before.items[0].id).toBe(5);
    expect(setJsonPath(before, 'user.new.deep', true)).toEqual({ user: { id: 1, new: { deep: true } }, items: [{ id: 5 }] });
  });
});

describe('applyChanges', () => {
  it('keeps the original when nothing changes', () => {
    const r = applyChanges(orig, {});
    expect(r.ok && r.request).toEqual(orig);
  });

  it('changes the id in the path through url, and query parameters through set_query', () => {
    const r = applyChanges(orig, { url: 'https://shop.test/api/users/2?view=full', setQuery: { view: null, lang: 'en' } });
    expect(r.ok && r.request.url).toBe('https://shop.test/api/users/2?lang=en');
  });

  it('replaces headers by name in any case, removes others, and keeps the hidden ones as recorded', () => {
    const r = applyChanges(orig, { setHeaders: { 'x-trace': 't2', 'X-New': 'n' }, removeHeaders: ['content-type'] });
    expect(r.ok && r.request.headers).toEqual({ Cookie: 'session=s3cr3t', 'x-trace': 't2', 'X-New': 'n' });
  });

  it('changes JSON fields by dotted path and keeps the rest of the body', () => {
    const r = applyChanges(orig, { setJson: { 'user.id': 2, 'user.role': 'admin' } });
    expect(r.ok && JSON.parse(r.request.body!)).toEqual({ user: { id: 2, role: 'admin' }, note: 'hi' });
  });

  it('applies body before set_json', () => {
    const r = applyChanges(orig, { body: '{"a":1}', setJson: { b: 2 } });
    expect(r.ok && JSON.parse(r.request.body!)).toEqual({ a: 1, b: 2 });
  });

  it('refuses set_json on a body that is not JSON', () => {
    const r = applyChanges({ ...orig, body: 'a=1' }, { setJson: { a: 2 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not JSON/);
  });

  it('refuses a method that cannot be sent', () => {
    const r = applyChanges(orig, { method: 'TRACE' });
    expect(r.ok).toBe(false);
  });
});

describe('describeChanges', () => {
  it('lists the changes for the approval question with secrets masked', () => {
    const lines = describeChanges({
      method: 'PUT',
      url: 'https://shop.test/api/users/2?token=zzz',
      setHeaders: { Authorization: 'Bearer abcdef123456', 'X-A': '1' },
      removeHeaders: ['Cookie'],
      setQuery: { password: 'pw1', id: '3' },
      setJson: { 'user.password': 'hunter2', 'user.id': 2 },
      body: '{"password":"p"}',
    }).join('\n');
    expect(lines).toContain('method → PUT');
    expect(lines).toContain('X-A: 1');
    expect(lines).toContain('remove header Cookie');
    expect(lines).toContain('id=3');
    expect(lines).toContain('user.id = 2');
    for (const secret of ['zzz', 'abcdef123456', 'pw1', 'hunter2']) expect(lines).not.toContain(secret);
  });

  it('says when there are no changes', () => {
    expect(describeChanges({})).toEqual(['no changes (sent as recorded)']);
  });
});

describe('setJsonPath limits', () => {
  it('refuses an index far past the end of a list', () => {
    expect(() => setJsonPath({ items: [1] }, 'items.4000000000', 1)).toThrow(/past the end/);
    expect(setJsonPath({ items: [1] }, 'items.1', 2)).toEqual({ items: [1, 2] });
  });
});
