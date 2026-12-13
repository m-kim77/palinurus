import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  allowingConfirm,
  allowingUpload,
  canAllowBeyondOnce,
  hostOfUrl,
  newSessionAllowance,
  originOfUrl,
  siteKey,
  type AllowDeps,
  type AutoAllowHook,
  type ConfirmChoice,
} from '../../src/lib/agent/allow';

function makeDeps(): AllowDeps {
  return {};
}

describe('pure helpers', () => {
  it('allows beyond once only for clicks', () => {
    expect(canAllowBeyondOnce('click')).toBe(true);
    expect(canAllowBeyondOnce('upload')).toBe(false);
    expect(canAllowBeyondOnce('eval')).toBe(false);
  });

  it('normalizes site keys to origins and migrates legacy host-only entries to https://', () => {
    expect(siteKey('https://Shop.com:443')).toBe('https://shop.com');
    expect(siteKey('http://example.com:8080/path')).toBe('http://example.com:8080');
    expect(siteKey('  example.com ')).toBe('https://example.com');
    expect(siteKey('www.example.com')).toBe('https://www.example.com');
    expect(siteKey(undefined)).toBe('');
    expect(siteKey('')).toBe('');
    expect(siteKey('com')).toBe('');
    expect(siteKey('http://localhost:5173')).toBe('http://localhost:5173');
    expect(siteKey('https://[::1]:8080')).toBe('https://[::1]:8080');
    expect(siteKey('javascript:alert(1)')).toBe('');
  });

  it('extracts the origin (and host) of http(s) urls only', () => {
    expect(originOfUrl('https://www.a.com:8080/x?y=1')).toBe('https://www.a.com:8080');
    expect(originOfUrl('http://a.com/p')).toBe('http://a.com');
    expect(originOfUrl('chrome://settings')).toBeUndefined();
    expect(originOfUrl('not a url')).toBeUndefined();
    expect(originOfUrl('')).toBeUndefined();
    expect(originOfUrl(undefined)).toBeUndefined();
    expect(hostOfUrl('https://www.a.com:8080/x?y=1')).toBe('www.a.com:8080');
  });
});

describe('allowingConfirm', () => {
  let session = newSessionAllowance();
  beforeEach(() => {
    session = newSessionAllowance();
  });

  const asker = (choice: ConfirmChoice) => vi.fn(async () => choice);

  it('returns false on deny and true on once, without remembering', async () => {
    const ask = asker('deny');
    const confirm = allowingConfirm(ask, session, makeDeps());
    expect(await confirm('Delete', 'click', 'a.com')).toBe(false);
    ask.mockResolvedValue('once');
    expect(await confirm('Delete', 'click', 'a.com')).toBe(true);
    expect(await confirm('Delete', 'click', 'a.com')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(session.clicksAllowed).toBe(false);
  });

  it('session choice stops asking for further clicks but not for upload or eval', async () => {
    const ask = asker('session');
    const confirm = allowingConfirm(ask, session, makeDeps());
    expect(await confirm('Delete', 'click', 'a.com')).toBe(true);
    expect(session.clicksAllowed).toBe(true);
    expect(await confirm('Remove', 'click', 'b.com')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    await confirm('file', 'upload', 'a.com');
    await confirm('1+1', 'eval', 'a.com');
    expect(ask).toHaveBeenCalledTimes(3);
    expect(session.clicksAllowed).toBe(true);
  });

  it('a session choice in one chat does not carry over to another chat or client', async () => {
    const other = newSessionAllowance();
    const ask = asker('session');
    await allowingConfirm(ask, session, makeDeps())('Delete', 'click', 'a.com');

    const askOther = asker('deny');
    const allowed = await allowingConfirm(askOther, other, makeDeps())('Delete', 'click', 'a.com');

    expect(allowed).toBe(false);
    expect(askOther).toHaveBeenCalledTimes(1);
    expect(other.clicksAllowed).toBe(false);
  });

  it('treats a session answer for upload and eval as once', async () => {
    const deps = makeDeps();
    const confirm2 = allowingConfirm(asker('session'), session, deps);
    expect(await confirm2('1+1', 'eval', 'a.com')).toBe(true);
    expect(session.clicksAllowed).toBe(false);
  });
});

describe('allowingConfirm with pay and buy buttons', () => {
  const origin = 'https://shop.example';
  const asker = (choice: ConfirmChoice) => vi.fn(async () => choice);
  const depsAsking = (asked: () => Promise<boolean>): AllowDeps => ({ loadPayAsked: asked });

  it('asks about a pay button as a question with no wider answer', async () => {
    const ask = asker('once');
    const confirm = allowingConfirm(ask, newSessionAllowance(), makeDeps());
    expect(await confirm('결제하기', 'click', origin)).toBe(true);
    expect(ask).toHaveBeenCalledWith('결제하기', 'pay', origin);
    expect(canAllowBeyondOnce('pay')).toBe(false);
  });

  it('asks about a buy button after "allow this session", and a no stays a no', async () => {
    const session = newSessionAllowance();
    session.clicksAllowed = true;
    const ask = asker('deny');
    expect(await allowingConfirm(ask, session, makeDeps())('Buy now', 'click', origin)).toBe(false);
    expect(ask).toHaveBeenCalledWith('Buy now', 'pay', origin);
  });

  it('does not remember a session answer given to a pay question', async () => {
    const session = newSessionAllowance();
    expect(await allowingConfirm(asker('session'), session, makeDeps())('Pay now', 'click', origin)).toBe(true);
    expect(session.clicksAllowed).toBe(false);
  });

  it('reads what else marked the press as risky, not only the name shown', async () => {
    const ask = asker('once');
    const confirm = allowingConfirm(ask, newSessionAllowance(), makeDeps());
    await confirm('Continue', 'click', origin, { context: 'checkout-submit' });
    expect(ask).toHaveBeenCalledWith('Continue', 'pay', origin);
  });

  it('asks about a pay button like any other click when the user turned the setting off', async () => {
    const ask = asker('once');
    const confirm = allowingConfirm(ask, newSessionAllowance(), depsAsking(async () => false));
    await confirm('결제하기', 'click', origin);
    expect(ask).toHaveBeenCalledWith('결제하기', 'click', origin);
  });

  it('asks when the setting cannot be read', async () => {
    const ask = asker('once');
    const deps = depsAsking(async () => {
      throw new Error('storage is gone');
    });
    await allowingConfirm(ask, newSessionAllowance(), deps)('Pay', 'click', origin);
    expect(ask).toHaveBeenCalledWith('Pay', 'pay', origin);
  });

  it('says in the tool result that it waited, when auto-allow is on', async () => {
    const check = vi.fn(async () => ({ allow: false as const, reason: 'kind' as const }));
    const session = newSessionAllowance();
    session.clicksAllowed = true;
    const answer = await allowingConfirm(asker('once'), session, makeDeps(), { by: 'chat', check })('Pay', 'click', origin, { url: `${origin}/cart`, sensitive: false });
    expect(answer).toEqual({ ok: true, note: expect.stringContaining('permission level asks') });
  });
});

describe('allowingConfirm with auto-allow', () => {
  const allowDecision = { allow: true as const, level: 'high' as const, category: 'send' as const };
  const detail = { url: 'https://blog.naver.com/write', tabId: 7, tabTitle: '글쓰기', sensitive: false, context: 'btn-publish' };
  const origin = 'https://blog.naver.com';

  it('answers yes without asking when the autonomy level covers the press, and says which level did', async () => {
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'deny');
    const check = vi.fn(async () => allowDecision);
    const answer = await allowingConfirm(ask, newSessionAllowance(), makeDeps(), { by: 'Claude Code', check })('발행', 'click', origin, detail);
    expect(ask).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith({ url: detail.url, what: '발행', context: 'btn-publish', sensitive: false, tabId: 7, tabTitle: '글쓰기', by: 'Claude Code' });
    expect(answer).toMatchObject({ ok: true });
    expect((answer as { note: string }).note).toContain('Auto-allowed');
    expect((answer as { note: string }).note).toContain('rule: high autonomy · publish/send');
  });

  it('asks as before when the rule does not cover it, and says that it waited and why', async () => {
    const check = vi.fn(async () => ({ allow: false as const, reason: 'kind' as const }));
    const allowed = await allowingConfirm(async () => 'once', newSessionAllowance(), makeDeps(), { by: 'chat', check })('결제하기', 'click', origin, detail);
    expect(allowed).toMatchObject({ ok: true });
    expect((allowed as { note: string }).note).toMatch(/waited for the user/i);
    expect((allowed as { note: string }).note).toMatch(/permission level asks/i);
    const denied = await allowingConfirm(async () => 'deny', newSessionAllowance(), makeDeps(), { by: 'chat', check })('결제하기', 'click', origin, detail);
    expect(denied).toMatchObject({ ok: false });
    expect((denied as { note: string }).note).toMatch(/permission level asks/i);
  });

  it('gives a reason for each way the rule can fall short, and none when auto-allow is simply off', async () => {
    const noteFor = async (reason: string) => {
      const answer = await allowingConfirm(async () => 'once', newSessionAllowance(), makeDeps(), { by: 'chat', check: async () => ({ allow: false, reason }) as never })('전송', 'click', origin, detail);
      return (answer as { note: string }).note;
    };
    const plain = await noteFor('off');
    for (const reason of ['kind', 'always', 'sensitive', 'burst', 'rule-ask']) expect((await noteFor(reason)).length, reason).toBeGreaterThan(plain.length);
  });

  it('treats a press as sensitive when it was not told otherwise', async () => {
    const check = vi.fn(async () => ({ allow: false as const, reason: 'sensitive' as const }));
    await allowingConfirm(async () => 'once', newSessionAllowance(), makeDeps(), { by: 'chat', check })('전송', 'click', origin);
    await allowingConfirm(async () => 'once', newSessionAllowance(), makeDeps(), { by: 'chat', check })('전송', 'click', origin, { url: detail.url });
    expect(check.mock.calls.map((c) => (c as unknown as [{ sensitive: boolean }])[0].sensitive)).toEqual([true, true]);
  });

  it('is never consulted for an upload or for JavaScript', async () => {
    const check = vi.fn(async () => allowDecision);
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'once');
    const confirm = allowingConfirm(ask, newSessionAllowance(), makeDeps(), { by: 'chat', check });
    await confirm('a.pdf', 'upload', origin, detail);
    await confirm('1+1', 'eval', origin, detail);
    expect(check).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('asks the user when the rule cannot be checked', async () => {
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'deny');
    const answer = await allowingConfirm(ask, newSessionAllowance(), makeDeps(), { by: 'chat', check: async () => Promise.reject(new Error('storage')) })('발행', 'click', origin, detail);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ ok: false });
  });

  it('leaves an answer the user already gave for the session as it is, once the rules were judged', async () => {
    const check = vi.fn(async () => ({ allow: false as const, reason: 'kind' as const }));
    const session = newSessionAllowance();
    session.clicksAllowed = true;
    expect(await allowingConfirm(async () => 'deny', session, makeDeps(), { by: 'chat', check })('발행', 'click', origin, detail)).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('allowingUpload', () => {
  const allowDecision = { allow: true as const, level: 'mid' as const, category: 'upload' as const };
  const detail = { url: 'https://blog.naver.com/write', tabId: 7, tabTitle: '글쓰기', sensitive: true };

  it('asks every time without a rule, as before', async () => {
    const ask = vi.fn(async () => true);
    expect(await allowingUpload(ask)('a.png → blog.naver.com', 'https://blog.naver.com', detail)).toBe(true);
    expect(await allowingUpload(async () => false)('a.png → blog.naver.com')).toBe(false);
    expect(ask).toHaveBeenCalledWith('a.png → blog.naver.com', 'https://blog.naver.com');
  });

  it('lets the file through unasked when the rule covers uploads, and says which rule did', async () => {
    const ask = vi.fn(async () => false);
    const check = vi.fn(async () => allowDecision);
    const answer = await allowingUpload(ask, { by: 'Claude Code', check })('a.png → blog.naver.com', 'https://blog.naver.com', detail);
    expect(ask).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ upload: true, url: detail.url, what: 'a.png → blog.naver.com', by: 'Claude Code' }));
    expect(answer).toEqual({ ok: true, note: 'Auto-allowed without asking the user (rule: medium autonomy · file upload).' });
  });

  it('asks when the rule does not cover it, and a no stays a no', async () => {
    const check = vi.fn(async () => ({ allow: false as const, reason: 'kind' as const }));
    const denied = await allowingUpload(async () => false, { by: 'chat', check })('a.png → blog.naver.com', 'https://blog.naver.com', detail);
    expect(denied).toMatchObject({ ok: false });
    const allowed = await allowingUpload(async () => true, { by: 'chat', check })('a.png → blog.naver.com', 'https://blog.naver.com', detail);
    expect(allowed).toMatchObject({ ok: true });
    expect((allowed as { note: string }).note).toMatch(/waited for the user/i);
  });
});

describe('resend approvals (kind request)', () => {
  it('ignore the session grant, never remember an answer, and are marked as resends for auto-allow, which asks about them at every level', async () => {
    const session = newSessionAllowance();
    session.clicksAllowed = true;
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'session');
    const confirm = allowingConfirm(ask, session, makeDeps());
    expect(await confirm('Resend DELETE a.com/x', 'request', 'https://a.com')).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(session.clicksAllowed).toBe(true);
    expect(canAllowBeyondOnce('request')).toBe(false);
    const auto = { by: 'chat', check: vi.fn(async () => ({ allow: true as const, level: 'high' as const, category: 'send' as const })) };
    const autoAsk = vi.fn(async (): Promise<ConfirmChoice> => 'deny');
    await allowingConfirm(autoAsk, newSessionAllowance(), makeDeps(), auto)('Resend POST a.com/x', 'request', 'https://a.com', { context: 'send' });
    // Marked as a resend, so the level and the rules ask about it at every level (see decide).
    expect(auto.check).toHaveBeenCalledWith(expect.objectContaining({ request: true }));
  });
});

describe("allowingConfirm with the user's own rules", () => {
  type Check = AutoAllowHook['check'];
  const hook = (result: Awaited<ReturnType<Check>>) => ({ by: 'chat', check: vi.fn<Check>(async () => result) });
  const rule = { id: 'r1', site: 'https://shop.example.com', text: 'Subscribe', effect: 'refuse' as const };
  const detail = { url: 'https://shop.example.com/plans', sensitive: false };

  it('"always refuse" stops the press without asking, past the session grant, and says the rule refused it', async () => {
    const session = newSessionAllowance();
    session.clicksAllowed = true;
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'once');
    const answer = await allowingConfirm(ask, session, makeDeps(), hook({ allow: false, reason: 'rule-refuse', rule }))('Subscribe', 'click', 'https://shop.example.com', detail);
    expect(answer).toMatchObject({ ok: false });
    expect((answer as { note: string }).note).toMatch(/the user's rule refuses this/);
    expect(ask).not.toHaveBeenCalled();
  });

  it('"ask first" asks even when the session was allowed', async () => {
    const session = newSessionAllowance();
    session.clicksAllowed = true;
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'deny');
    const answer = await allowingConfirm(ask, session, makeDeps(), hook({ allow: false, reason: 'rule-ask', rule: { ...rule, effect: 'ask' } }))('Subscribe', 'click', 'https://shop.example.com', detail);
    expect(ask).toHaveBeenCalledTimes(1);
    expect((answer as { note: string }).note).toMatch(/user's rule asks/);
  });

  it('names the rule when one let the press through', async () => {
    const answer = await allowingConfirm(vi.fn(), newSessionAllowance(), makeDeps(), hook({ allow: true, level: 'low', category: 'pay', rule: { ...rule, effect: 'allow' } }))('Subscribe', 'click', 'https://shop.example.com', detail);
    expect(answer).toMatchObject({ ok: true });
    expect((answer as { note: string }).note).toMatch(/Auto-allowed without asking the user \(the user's rule: "Subscribe" on https:\/\/shop\.example\.com\)/);
  });

  it('offers "don\'t ask again for this button on this site" and saves a run-right-away rule from it', async () => {
    const saved: unknown[] = [];
    const deps = { ...makeDeps(), saveRule: async (r: unknown) => void saved.push(r) };
    const ask = vi.fn(async (): Promise<ConfirmChoice> => 'rule');
    const answer = await allowingConfirm(ask, newSessionAllowance(), deps, hook({ allow: false, reason: 'kind' }))('Subscribe', 'click', 'https://shop.example.com', detail);
    expect(ask).toHaveBeenCalledWith('Subscribe', 'pay', 'https://shop.example.com', { rule: true });
    expect(answer).toMatchObject({ ok: true });
    expect(saved).toEqual([expect.objectContaining({ site: 'https://shop.example.com', text: 'Subscribe', effect: 'allow' })]);
  });

  it('does not offer it for sensitive questions, resends, JavaScript, or without a site', async () => {
    const offered = async (what: string, kind: 'click' | 'request' | 'eval', host: string | undefined, d: object) => {
      const ask = vi.fn(async (..._args: unknown[]): Promise<ConfirmChoice> => 'rule');
      const deps = { ...makeDeps(), saveRule: vi.fn(async () => undefined) };
      await allowingConfirm(ask, newSessionAllowance(), deps, hook({ allow: false, reason: 'kind' }))(what, kind, host, d);
      expect(deps.saveRule).not.toHaveBeenCalled();
      return ask.mock.calls[0]?.[3];
    };
    expect(await offered('Pay', 'click', 'https://shop.example.com', { sensitive: true })).toBeUndefined();
    expect(await offered('Pay', 'click', 'https://shop.example.com', {})).toBeUndefined();
    expect(await offered('Resend POST x', 'request', 'https://shop.example.com', { sensitive: false })).toBeUndefined();
    expect(await offered('1+1', 'eval', 'https://shop.example.com', { sensitive: false })).toBeUndefined();
    expect(await offered('Subscribe', 'click', undefined, { sensitive: false })).toBeUndefined();
    expect(await offered('x', 'click', 'https://shop.example.com', { sensitive: false })).toBeUndefined();
  });
});

describe('the rule choice when an "ask first" rule asked (security review)', () => {
  it('is not offered: a run-right-away rule would never act there', async () => {
    const ask = vi.fn(async (..._args: unknown[]): Promise<ConfirmChoice> => 'once');
    const check = vi.fn(async () => ({ allow: false as const, reason: 'rule-ask' as const }));
    await allowingConfirm(ask, newSessionAllowance(), makeDeps(), { by: 'chat', check })('Subscribe', 'click', 'https://shop.example.com', { url: 'https://shop.example.com/', sensitive: false });
    expect(ask.mock.calls[0]?.[3]).toBeUndefined();
  });
});
