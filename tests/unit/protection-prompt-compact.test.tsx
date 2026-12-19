// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { TerminalProtectionPrompt } from '../../src/sidepanel/components/terminal-tab/TerminalProtectionPrompt';
import type { ProtectionFlow } from '../../src/sidepanel/components/terminal-tab/useProtectionFlow';
import type { ProtectionPrompt } from '../../src/sidepanel/terminal-protection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flow = (): ProtectionFlow => ({
  staleNow: [], staleLeft: [], repicked: new Set(), repickError: undefined, repickFolder: vi.fn(async () => {}),
  startAgain: vi.fn(), confirmProtection: vi.fn(), declineProtection: vi.fn(),
});
const ORANGE: ProtectionPrompt = { kind: 'partial', status: { status: 'orange', reasons: ['내 MCP 서버는 보호 밖에서 실행됩니다', '네트워크는 제한되지 않습니다'], needs_confirm: true } };
const RED: ProtectionPrompt = { kind: 'unprotected', status: { status: 'red', reasons: ['샌드박스 설정을 만들지 못했습니다'], needs_confirm: true } };

describe('TerminalProtectionPrompt, kept short', () => {
  let host: HTMLDivElement;
  let root: Root;
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const show = (prompt: ProtectionPrompt, f = flow()) => {
    act(() => root.render(<TerminalProtectionPrompt prompt={prompt} flow={f} cliName="Claude Code" starting={false} />));
    return f;
  };

  beforeEach(() => {
    setLang('ko');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('a partial refusal says its status and, in one line, what starting means and what is outside the protection', () => {
    show(ORANGE);
    expect(q('protection-prompt-status')!.textContent).toContain('🟠');
    expect(q('protection-prompt-status')!.textContent).toContain('일부 보호');
    expect(q('protection-prompt-risk')!.textContent).toBe('일부만 보호된 채 실행됩니다 — 내 MCP 서버는 보호 밖에서 실행됩니다');
  });

  it('the reasons and the never-remembered note are folded under 자세히, and unfold', () => {
    show(ORANGE);
    const more = q('protection-prompt-more') as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(more.querySelector('summary')!.textContent).toBe('자세히 (2)');
    expect(more.textContent).toContain('네트워크는 제한되지 않습니다');
    expect(more.textContent).toContain('이번 한 번만 적용되고 기억하지 않습니다');
    act(() => more.querySelector('summary')!.click());
    expect(more.open).toBe(true);
  });

  it('a red refusal says it runs without protection and offers only the one-time start, or not starting', () => {
    const f = show(RED);
    expect(q('protection-prompt-risk')!.textContent).toContain('폴더 보호 없이 실행됩니다');
    expect(q('protection-confirm')!.textContent).toBe('보호 없이 이번만 시작');
    act(() => q('protection-cancel')!.click());
    expect(f.declineProtection).toHaveBeenCalledTimes(1);
    expect(f.confirmProtection).not.toHaveBeenCalled();
  });

  it('starting is the user’s click only', () => {
    const f = show(ORANGE);
    expect(f.confirmProtection).not.toHaveBeenCalled();
    act(() => q('protection-confirm')!.click());
    expect(f.confirmProtection).toHaveBeenCalledTimes(1);
  });
});
