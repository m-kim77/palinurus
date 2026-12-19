// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { Conversation } from '../../src/lib/native/protocol';
import { CliConversation, type CliView } from '../../src/sidepanel/components/terminal-tab/CliConversation';
import type { TerminalController } from '../../src/sidepanel/terminal';

it.each(['single poll', 'multiple polls'])('confirms Codex input once and unlocks after completion (%s)', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  setLang('ko');
  const host = document.createElement('div');
  const root = createRoot(host);
  const view: CliView = { chat: true, draft: 'ping' };
  const user = { role: 'user', text: 'ping' } as const;
  const reply = { role: 'assistant', text: 'pong' } as const;
  const fresh = mode === 'single poll';
  let snapshot: Conversation = { session_id: 'test', available: true, busy: false, messages: fresh ? [] : [user] };
  const sendInput = vi.fn();
  const terminal = { conversation: async () => snapshot, sendInput, limits: {} } as unknown as TerminalController;
  const tick = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  };
  try {
    await act(async () => root.render(
      <CliConversation id="test" name="Codex" active blocked={false} view={view} terminal={terminal}
        photos={[]} onAttach={vi.fn()} onRaw={vi.fn()} onStop={vi.fn()} />,
    ));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="보내기"]')!.click());
    expect(view.pending?.text).toBe('ping');
    if (!fresh) {
      // A late reply to an identical earlier prompt cannot confirm the new paste.
      snapshot = { ...snapshot, messages: [user, reply] };
      await tick(1800);
      expect(view.pending).toBeDefined();
      snapshot = { ...snapshot, busy: true, messages: [user, reply, user] };
      await tick(750);
      expect(view.pending).toBeUndefined();
      expect(host.querySelector('[role=status]')?.textContent).toBe('작업 중…');
    }
    snapshot = { ...snapshot, busy: false, messages: fresh ? [user, reply] : [user, reply, user, reply] };
    await tick(fresh ? 1800 : 750);
    expect(view.pending).toBeUndefined();
    expect(host.querySelector('[role=status]')).toBeNull();
    await tick(5000);
    expect(host.querySelectorAll('.cli-user')).toHaveLength(fresh ? 1 : 2);
    expect(host.querySelector('.cli-user')?.textContent).toBe('ping');
    expect(host.querySelectorAll('article')).toHaveLength(fresh ? 1 : 2);
    expect(host.querySelector('article:last-of-type')?.textContent).toContain('pong');
    expect(host.querySelector('[role=status], .cli-recover')).toBeNull();
    expect(host.querySelector('button[aria-label="보내기"]')).toBeTruthy();
    expect(sendInput).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
