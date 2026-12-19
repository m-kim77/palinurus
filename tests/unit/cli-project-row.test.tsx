// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { ProtectionStatus } from '../../src/lib/native/protocol';
import { CliProjectRow } from '../../src/sidepanel/sessions/CliProjectRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const red: ProtectionStatus = { status: 'red', reasons: ['샌드박스를 켤 수 없습니다'], needs_confirm: true };
const orange: ProtectionStatus = { status: 'orange', reasons: ['일부 폴더만 보호됩니다'], needs_confirm: true };
const none: ProtectionStatus = { status: 'none', reasons: [], needs_confirm: false };

describe('CliProjectRow protection mark', () => {
  let host: HTMLDivElement;
  let root: Root;
  const render = (protection: ProtectionStatus, over: Partial<Parameters<typeof CliProjectRow>[0]> = {}) =>
    act(() => root.render(<CliProjectRow known projectName="앱" folderCount={2} agentName="Codex" protection={protection} {...over} />));
  const mark = () => host.querySelector<HTMLElement>('[data-testid=cli-project-protection]');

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

  it('a failed protection is a small red sign that stays on screen; its reasons are in the hover text, not in lines under the row', () => {
    render(red);

    expect(mark()!.getAttribute('data-level')).toBe('red');
    expect(mark()!.title).toContain('보호 실패');
    expect(mark()!.title).toContain('샌드박스를 켤 수 없습니다');
    expect(mark()!.getAttribute('aria-label')).toContain('샌드박스를 켤 수 없습니다');
    expect(host.querySelector('[data-testid=cli-project-protection-detail]')).toBeNull();
    expect(host.textContent).not.toContain('보호 없음');
  });

  it('a partial protection is an orange sign with its reasons on hover', () => {
    render(orange);

    expect(mark()!.getAttribute('data-level')).toBe('orange');
    expect(mark()!.title).toContain('일부 보호');
    expect(mark()!.title).toContain('일부 폴더만 보호됩니다');
  });

  it('the sign is never inside the button that opens the rights sheet', () => {
    render(red, { onOpen: vi.fn() });

    expect(host.querySelector('[data-testid=cli-project-open]')!.contains(mark())).toBe(false);
  });

  it('shows nothing for no protection status', () => {
    render(none);

    expect(mark()).toBeNull();
  });
});
