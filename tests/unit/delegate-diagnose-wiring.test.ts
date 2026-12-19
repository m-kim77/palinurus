import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatResult, LLMClient } from '../../src/lib/providers/types';
import { setLang } from '../../src/lib/i18n';
import { answer, baseSettings, call, fakeTabs, scripted, type Reply } from './delegate-fakes';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} } },
  storage: { local: { get: async () => ({}), set: async () => undefined, remove: async () => undefined } },
});
vi.mock('../../src/lib/autoallow/store', () => ({ autoAllow: { check: vi.fn(async () => ({ allow: false, reason: 'off' })) } }));

const { DelegateManager } = await import('../../src/lib/delegate/manager');
const { viewRecord } = await import('../../src/lib/delegate/view');

setLang('en');
afterEach(() => vi.useRealTimers());

const VAULT_VALUE = 'vault-value-Zq81xK';
const TYPED_PASSWORD = 'typed-pass-Wm42Lp';
const reply = (note: string): ChatResult => ({ content: JSON.stringify({ kind: 'missing-tool', needed: 'save-file', needed_text: note, where: 1, note }), toolCalls: [], promptTokens: 5, outputTokens: 5 });

function build(client: LLMClient, parentSecrets?: () => string[]) {
  const manager = new DelegateManager({ settings: async () => baseSettings({ diagnoseStuck: true }), tabs: fakeTabs(), user: { ask: async () => 'once' as const }, client: () => client, usage: async () => undefined });
  const start = async (vault: unknown = undefined) => {
    const res = await manager.start({
      requester: { session: 's1', client: 'C' },
      connection: 'p1',
      task: 'x',
      maxSteps: 1,
      vault: async () => ({ vault: vault as never, vaultLocked: false }),
      ...(parentSecrets ? { parentSecrets } : {}),
    });
    if (!res.ok) throw new Error(res.error);
    return res.record;
  };
  return { manager, start };
}

describe('the stuck diagnosis keeps the run secrets from the model and the notes', () => {
  it('hides the vault value and a typed password in the question and in the stored notes', async () => {
    let learned = false;
    // The failing call's name carries both secrets; the parent learns the typed one only after the run's record was made.
    const client = scripted([call(`tool_${VAULT_VALUE}_${TYPED_PASSWORD}`), reply(`needs ${VAULT_VALUE} and ${TYPED_PASSWORD}`)]);
    const chat = client.chat.bind(client);
    client.chat = async (m, t, s, d) => {
      learned = true;
      return chat(m, t, s, d);
    };
    const { manager, start } = build(client, () => (learned ? [TYPED_PASSWORD] : []));
    const rec = await start([{ key: 'k', label: 'k', value: VAULT_VALUE, kind: 'secret', origins: [] }]);

    await vi.waitFor(() => expect(manager.diagnosisOf(rec.run)).toBeDefined());

    const question = JSON.stringify(client.seen.at(-1));
    expect(question).not.toContain(VAULT_VALUE);
    expect(question).not.toContain(TYPED_PASSWORD);
    const notes = JSON.stringify(manager.diagnosisOf(rec.run));
    expect(notes).not.toContain(VAULT_VALUE);
    expect(notes).not.toContain(TYPED_PASSWORD);
  });
});

describe('blocked_by reaches the requester', () => {
  it('carries the closed values after the diagnosis, in the answer view the kind and category only, never the note', async () => {
    const client = scripted([call('get_page'), reply('PRIVATE-NOTE')]);
    const { manager, start } = build(client);
    const rec = await start();
    await vi.waitFor(() => expect(manager.diagnosisOf(rec.run)).toBeDefined());

    const got = await manager.wait('s1', rec.run, { timeoutMs: 0 });
    const answerView = viewRecord(got!, 'answer');
    const fullView = viewRecord(got!, 'full');

    expect(answerView.blocked_by).toEqual({ kind: 'missing-tool', needed: 'save-file' });
    expect(fullView.blocked_by).toMatchObject({ kind: 'missing-tool', needed: 'save-file', where: 1 });
    expect(JSON.stringify([answerView, viewRecord(got!, 'summary'), fullView])).not.toContain('PRIVATE-NOTE');
  });

  it('has no blocked_by before the diagnosis is in or for a run that finished well', async () => {
    const { manager, start } = build(scripted([answer('ok')]));
    const rec = await start();
    await vi.waitFor(() => expect(manager.records().find((r) => r.run === rec.run)?.state).toBe('done'));
    const got = await manager.wait('s1', rec.run, { timeoutMs: 0 });
    expect(viewRecord(got!, 'full').blocked_by).toBeUndefined();
  });
});

describe('evicting a run during its diagnosis', () => {
  it('ends the question and a late answer writes nothing', async () => {
    let release: (r: ChatResult) => void = () => undefined;
    let aborted = false;
    const usage = vi.fn(async () => undefined);
    const replies: Reply[] = [call('get_page')];
    const client = scripted(replies);
    const first = client.chat.bind(client);
    client.chat = async (m, t, s, d) => {
      if (client.calls === 0) return first(m, t, s, d);
      client.calls += 1;
      s?.addEventListener('abort', () => (aborted = true));
      return new Promise<ChatResult>((resolve) => (release = resolve));
    };
    const manager = new DelegateManager({ settings: async () => baseSettings({ diagnoseStuck: true }), tabs: fakeTabs(), user: { ask: async () => 'once' as const }, client: () => client, usage });
    const rec = await (async () => {
      const r = await manager.start({ requester: { session: 's1', client: 'C' }, connection: 'p1', task: 'x', maxSteps: 1, vault: async () => ({ vault: undefined, vaultLocked: false }) });
      if (!r.ok) throw new Error(r.error);
      return r.record;
    })();
    await vi.waitFor(() => expect(manager.isDiagnosing(rec.run)).toBe(true));
    const calls = usage.mock.calls.length;

    // Reading the finished run, then more finished runs than are kept, evicts it.
    const entries = (manager as unknown as { entries: Map<string, unknown> }).entries;
    (manager as unknown as { drop(id: string): void }).drop(rec.run);
    release(reply('late'));
    await new Promise((r) => setTimeout(r, 10));

    expect(entries.has(rec.run)).toBe(false);
    expect(aborted).toBe(true);
    expect(usage.mock.calls.length).toBe(calls);
    expect(manager.diagnosisOf(rec.run)).toBeUndefined();
  });
});
